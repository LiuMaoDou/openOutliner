import { createHash } from "node:crypto"
import type { SqlDatabase } from "../shared/sql.js"
import { snapshot, type Row, type Snapshot } from "../shared/sync.js"
import { archivedContent } from "../shared/syncSafety.js"

const contentDigest = (row: Row) => createHash("sha256").update(archivedContent(row)).digest("hex")

// Operator-only repair using trusted, chronological SQLite backups. A missing
// row by itself is never sufficient evidence. Require a known archive receipt
// or a trashed node immediately before a verified purge. Never trust browser
// exports for this operation. The caller verifies the transition and commits.
export function indexArchiveVersions(db: SqlDatabase, history: readonly Snapshot[], afterPurge: Snapshot, removedAt: string) {
  const last = history.at(-1)
  if (!last || !Number.isFinite(Date.parse(removedAt))) throw new Error("Invalid archive range")
  const current = snapshot(db)
  const lookup = db.prepare("SELECT * FROM sync_deletions WHERE object_type = ? AND object_id = ?")
  const record = db.prepare(`INSERT INTO sync_deletions
    (object_type, object_id, created_at, removed_at, device_id, source, archive_digest)
    VALUES ('nodes', ?, ?, ?, 'unknown', 'archive', ?)`)
  const remember = db.prepare("INSERT OR IGNORE INTO sync_archive_versions VALUES (?, ?, ?)")
  for (const table of ["workspaces", "nodes"] as const) {
    const present = new Set([...afterPurge[table], ...current[table]].map(row => row.id))
    const versions = history.map(data => new Map(data[table].map(row => [row.id, row])))
    for (const row of last[table]) {
      if (present.has(row.id)) continue
      const receipt = lookup.get(table, row.id)
      if (receipt) {
        if (receipt.source !== "archive" || receipt.created_at !== row.created_at ||
            receipt.removed_at !== removedAt || receipt.archive_digest !== contentDigest(row)) continue
      } else if (table !== "nodes" || !row.deleted_at || row.parent_id === null ||
                 !(Date.parse(String(row.deleted_at)) <= Date.parse(removedAt))) continue

      // Walk backwards only through a continuous lifetime. A reused ID, a gap
      // or an earlier purge must not authorize removing a different record.
      const hashes = new Set<string>()
      for (let i = versions.length - 1; i >= 0; i--) {
        const prior = versions[i].get(row.id)
        if (!prior || prior.created_at !== row.created_at) break
        if (table === "nodes" && prior.deleted_at !== null) continue
        hashes.add(contentDigest(prior))
      }
      const primary = receipt?.archive_digest ?? hashes.values().next().value
      if (typeof primary !== "string" || !primary) continue
      if (!receipt) record.run(row.id, row.created_at, removedAt, primary)
      for (const hash of hashes) if (hash !== primary) remember.run(table, row.id, hash)
    }
  }
}
