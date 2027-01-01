import type { SqlDatabase } from "../shared/sql.js"

// Server metadata only. A full restore/replacement is not evidence of a
// deletion. Re-creating an ID invalidates even an old, identical receipt.
export function installDeletionLog(db: SqlDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_batches (
      batch_id TEXT PRIMARY KEY,
      request_hash TEXT,
      revision TEXT,
      recorded_at TEXT NOT NULL,
      CHECK ((request_hash IS NULL) = (revision IS NULL))
    );
    CREATE TABLE IF NOT EXISTS sync_deletions (
      object_type TEXT NOT NULL CHECK (object_type IN ('workspaces', 'nodes')),
      object_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      removed_at TEXT NOT NULL,
      device_id TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('server', 'sync', 'archive')),
      archive_digest TEXT,
      PRIMARY KEY (object_type, object_id)
    );
    CREATE TABLE IF NOT EXISTS sync_archive_versions (
      object_type TEXT NOT NULL,
      object_id TEXT NOT NULL,
      digest TEXT NOT NULL CHECK (length(digest) = 64),
      PRIMARY KEY (object_type, object_id, digest),
      FOREIGN KEY (object_type, object_id) REFERENCES sync_deletions(object_type, object_id) ON DELETE CASCADE
    );
    CREATE TRIGGER IF NOT EXISTS invalidate_workspace_deletion AFTER INSERT ON workspaces
    BEGIN DELETE FROM sync_deletions WHERE object_type = 'workspaces' AND object_id = NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS invalidate_node_deletion AFTER INSERT ON nodes
    BEGIN DELETE FROM sync_deletions WHERE object_type = 'nodes' AND object_id = NEW.id; END;
  `)
}
