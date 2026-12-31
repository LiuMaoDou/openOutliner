import { createHash } from "node:crypto";
import { z } from "zod";
import { removedSystemWorkspaceNames } from "../shared/syncSafety.js"
import { canonicalSnapshot, RevisionWindow, type FullEnvelope } from "../shared/syncProtocol.js";
import type { SqlDatabase } from "../shared/sql.js";
import { MAX_SYNC_CHANGES } from "../shared/uploadLimits.js";
import { tables, rowKey, snapshot, mergeChanges, applySnapshotChanges, SyncConflict, type Change, type Table } from "../shared/sync.js";

const row = z.record(z.string(), z.union([z.string(), z.number().finite(), z.null()]));
const payload = z.object({ deviceId: z.string().uuid().optional(), changes: z.array(z.object({ table: z.enum(tables), key: z.string(), before: row.nullable(), after: row.nullable() })).max(MAX_SYNC_CHANGES) });
export class SyncService {
  private revisions = new RevisionWindow();
  private lastPull?: { token: string; revision: string };
  constructor(private db: SqlDatabase & { readonly isTransaction?: boolean }) {}

  // data_version covers CLI/MCP and other connections. total_changes covers
  // writes on this connection. Never cache uncommitted reads or snapshot data.
  private readToken(): string | undefined {
    if (this.db.isTransaction !== false) return;
    const external = this.db.prepare("PRAGMA data_version").get()?.data_version;
    const local = this.db.prepare("SELECT total_changes() AS writes").get()?.writes;
    if (Number.isSafeInteger(external) && Number.isSafeInteger(local)) return external + ":" + local;
  }

  pullIncremental(baseRevision?: string | null) {
    // Capture the token before pull. A concurrent commit during pull may
    // cause a cache miss on the next poll, never a false acknowledgement.
    const token = this.readToken();
    if (token && baseRevision && this.lastPull?.token === token && this.lastPull.revision === baseRevision) {
      this.revisions.expire();
      return { version: 2 as const, baseRevision, revision: baseRevision, changes: [] };
    }
    const full = this.pull();
    this.lastPull = token ? { token, revision: full.revision } : undefined;
    return this.incremental(full, baseRevision);
  }

  pull(): FullEnvelope {
    this.db.exec("SAVEPOINT sync_pull");
    let data: ReturnType<typeof snapshot>;
    try {
      data = snapshot(this.db);
      this.db.exec("RELEASE sync_pull");
    } catch (error) {
      this.db.exec("ROLLBACK TO sync_pull; RELEASE sync_pull");
      throw error;
    }
    return { version: 1, revision: createHash("sha256").update(canonicalSnapshot(data)).digest("hex"), data };
  }
  incremental(full: FullEnvelope, baseRevision?: string | null) {
    return this.revisions.response(full, baseRevision);
  }
  deletions() {
    this.db.exec("SAVEPOINT deletion_log")
    try {
      const revision = this.pull().revision
      const removals = this.db.prepare("SELECT * FROM sync_deletions").all()
      this.db.exec("RELEASE deletion_log")
      return { revision, removals }
    } catch (error) {
      this.db.exec("ROLLBACK TO deletion_log; RELEASE deletion_log")
      throw error
    }
  }
  push(input: unknown) {
    const { changes, deviceId } = payload.parse(input);
    const columnsByTable = new Map<Table, string[]>();
    for (const change of changes) {
      let columns = columnsByTable.get(change.table);
      if (!columns) {
        columns = this.db.prepare(`PRAGMA table_info(${change.table})`).all().map(column => String(column.name));
        columnsByTable.set(change.table, columns);
      }
      for (const value of [change.before, change.after]) {
        if (value && (rowKey(change.table, value) !== change.key || Object.keys(value).length !== columns.length || columns.some(key => !(key in value)))) throw new Error("同步数据结构不匹配，请刷新应用。");
      }
    }
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const current = snapshot(this.db);
      const merged = mergeChanges(current, changes as Change[]);
      const removedSystemWorkspaces = removedSystemWorkspaceNames(current, merged)
      if (removedSystemWorkspaces.length) {
        throw new SyncConflict(current, removedSystemWorkspaces.map(name => `系统 ${name} 工作区不能通过同步删除。请保留 ${name} 或恢复缺失的节点。`))
      }
      try { applySnapshotChanges(this.db, current, merged); }
      catch (error) { throw new SyncConflict(current, [error instanceof Error ? error.message : "数据关联冲突"]); }
      // Compare committed identities, not SQL DELETE statements: the checked
      // replacement path also temporarily deletes unchanged rows.
      if (changes.some(change => !change.after && (change.table === "nodes" || change.table === "workspaces"))) {
        const record = this.db.prepare(`INSERT INTO sync_deletions
          (object_type, object_id, created_at, removed_at, device_id, source) VALUES (?, ?, ?, ?, ?, 'sync')`)
        const now = new Date().toISOString()
        for (const table of ["workspaces", "nodes"] as const) {
          const remaining = new Set(merged[table].map(row => row.id))
          for (const row of current[table]) {
            if (!remaining.has(row.id)) record.run(table, row.id, row.created_at, now, deviceId ?? "legacy")
          }
        }
      }
      const result = this.pull();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) { this.db.exec("ROLLBACK;"); throw error; }
  }
}
