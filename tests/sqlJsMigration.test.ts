import { describe, expect, it } from "vitest";
import initSqlJs, { type Database } from "sql.js";
import { sqlJsAdapter as adapter } from "../src/web/sqlJsAdapter.js";
import { migrate, SCHEMA_VERSION } from "../src/backend/shared/schema.js";
import { replaceSnapshot, snapshot } from "../src/backend/shared/sync.js";
import { upgradeStoredState } from "../src/backend/shared/storedState.js";

describe("migration using the browser's actual sql.js engine", () => {
  it("reuses one insert per table and rolls back a broken batch without losing the previous rows", async () => {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    try {
      const sql = adapter(db);
      migrate(sql);
      sql.exec(`INSERT INTO workspaces (id,name,root_node_id,created_at,updated_at) VALUES ('w','Notes','r','a','b');
        INSERT INTO nodes (id,workspace_id,parent_id,title,created_at,updated_at) VALUES
        ('r','w',NULL,'Root','a','b'), ('1','w','r','中文','a','b'), ('2','w','r','Last','a','b');`);
      const before = snapshot(sql);
      sql.exec("DELETE FROM nodes");
      replaceSnapshot(sql, before);
      expect(snapshot(sql)).toEqual(before);
      const invalid = { ...before, nodes: [...before.nodes, before.nodes[0]] };
      expect(() => replaceSnapshot(sql, invalid)).toThrow();
      expect(snapshot(sql)).toEqual(before);
      db.export();
      const query = sql.prepare("SELECT title, parent_id FROM nodes WHERE id=?");
      expect(query.get("r")).toEqual({ title: "Root", parent_id: null });
      expect(query.get("1")).toEqual({ title: "中文", parent_id: "r" });
      expect(query.get("missing")).toBeUndefined();
    } finally { db.close(); }
  });

  it("upgrades persisted old bytes, aligns the baseline, and survives a reopen", async () => {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    let reopened: Database | undefined;
    try {
      const sql = adapter(db);
      migrate(sql);
      sql.exec(`INSERT INTO workspaces (id,name,root_node_id,created_at,updated_at) VALUES ('w','Old','r','2026-01-01','2026-01-01');
        INSERT INTO nodes (id,workspace_id,title,body,created_at,updated_at) VALUES ('r','w','Old','Keep me','2026-01-01','2026-01-01');
        PRAGMA user_version=0; ALTER TABLE nodes DROP COLUMN due_date;`);
      const base = snapshot(sql), bytes = db.export();
      sql.exec("UPDATE nodes SET body='Pending edit' WHERE id='r'");
      migrate(sql);
      const upgraded = upgradeStoredState({ bytes, base, revision: "remote", backups: [] }, sql, db.export());
      reopened = new SQL.Database(upgraded.bytes);
      const next = adapter(reopened);
      expect(migrate(next)).toBe(false);
      expect(next.prepare("PRAGMA user_version").get()?.user_version).toBe(SCHEMA_VERSION);
      expect(next.prepare("SELECT body, due_date FROM nodes WHERE id='r'").get()).toEqual({ body: "Pending edit", due_date: null });
      expect(upgraded.base.nodes[0].body).toBe("Keep me");
      expect(upgraded.base.nodes[0].due_date).toBeNull();
    } finally { reopened?.close(); db.close(); }
  });
});

it("upgrades v2 WASM databases and restores out-of-order rows with foreign keys enabled", async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  try {
    const sql = adapter(db);
    db.run("PRAGMA foreign_keys=ON");
    migrate(sql);
    db.run("DROP INDEX idx_nodes_parent; PRAGMA user_version=2");
    expect(migrate(sql)).toBe(true);
    expect(sql.prepare("PRAGMA index_info(idx_nodes_parent)").get()?.name).toBe("parent_id");
    db.run(`INSERT INTO workspaces (id,name,root_node_id,created_at,updated_at) VALUES ('w','Notes','z','a','a');
      INSERT INTO nodes (id,workspace_id,parent_id,title,created_at,updated_at) VALUES
      ('z','w',NULL,'Root','a','a'), ('b','w','z','Parent','a','a'), ('a','w','b','子节点','a','a');`);
    const before = snapshot(sql);
    expect(before.nodes.map(row => row.id)).toEqual(["a", "b", "z"]);
    replaceSnapshot(sql, before);
    expect(snapshot(sql)).toEqual(before);
    const invalid = structuredClone(before);
    invalid.nodes[0].parent_id = "missing";
    expect(() => replaceSnapshot(sql, invalid)).toThrow();
    expect(snapshot(sql)).toEqual(before);
    expect(sql.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { db.close(); }
});
