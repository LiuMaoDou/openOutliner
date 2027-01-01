import { createHash } from "node:crypto"
import { expect, it } from "vitest"
import { openDatabase } from "../src/backend/db/database.js"
import { OutlinerService } from "../src/backend/services/outliner.js"
import { SyncService } from "../src/backend/services/sync.js"
import { indexArchiveVersions } from "../src/backend/services/archiveReceipts.js"
import { replaceSnapshot, snapshot } from "../src/backend/shared/sync.js"
import { archivedContent, verifiedMerge, type DeletionLog } from "../src/web/deletionReview.js"

const hash = (input: string) => createHash("sha256").update(input).digest("hex")
const digest = async (input: string) => hash(input)
const removedAt = "2099-01-01T00:00:00Z"

it("reconciles a long-offline client across rename, trash, purge and workspace deletion without accepting local edits", async () => {
  const db = openDatabase(":memory:")
  try {
    const service = new OutlinerService(db), sync = new SyncService(db)
    const keep = service.createWorkspace("Keep")
    const branch = service.createWorkspace("Branch")
    const item = service.createNode({ parentId: keep.rootNodeId, title: "Original" })
    const child = service.createNode({ parentId: branch.rootNodeId, title: "Child" })
    const old = snapshot(db)
    service.updateNode(item.id, { title: "Renamed" })
    service.updateNode(child.id, { collapsed: true })
    const newer = snapshot(db)
    service.deleteNode(item.id)
    const trash = snapshot(db)
    service.emptyRecycleBin()
    service.deleteWorkspace(branch.id)
    const cloud = snapshot(db)
    db.exec("DELETE FROM sync_deletions")
    const log = () => sync.deletions() as DeletionLog
    const verify = (local = old) => verifiedMerge(old, local, cloud, log(), digest)
    const history = [old, newer, trash]
    indexArchiveVersions(db, history, cloud, removedAt)
    expect(log().removals).toHaveLength(1)
    expect(await verify()).toBeUndefined()
    // The earlier importer recorded only rows still active before the purge.
    for (const table of ["workspaces", "nodes"] as const) {
      for (const row of trash[table].filter(row => row.id === branch.id || row.workspace_id === branch.id)) {
        db.prepare("INSERT INTO sync_deletions VALUES (?,?,?,?,'unknown','archive',?)")
          .run(table, row.id, row.created_at, removedAt, hash(archivedContent(row)))
      }
    }
    expect(await verify()).toBeUndefined()
    indexArchiveVersions(db, history, cloud, removedAt)
    const result = await verify()
    expect(result?.pending).toBe(0)
    expect(result?.merged).toEqual(cloud)
    expect((await verifiedMerge(newer, newer, cloud, log(), digest))?.pending).toBe(0)
    const altered = structuredClone(old)
    altered.nodes.find(row => row.id === item.id)!.title = "Renamed"
    expect(await verify(altered)).toBeUndefined()
    altered.nodes.find(row => row.id === item.id)!.title = "Not in any backup"
    expect(await verifiedMerge(altered, altered, cloud, log(), digest)).toBeUndefined()
    const first = log()
    indexArchiveVersions(db, history, cloud, removedAt)
    expect(log()).toEqual(first)
    expect(snapshot(db)).toEqual(cloud)
    replaceSnapshot(db, old)
    expect(log().removals).toHaveLength(0)
    expect(db.prepare("SELECT * FROM sync_archive_versions").all()).toHaveLength(0)
  } finally { db.close() }
})

it("never infers a purge from missing live records, reused IDs, a gap or a row already restored", () => {
  const db = openDatabase(":memory:")
  try {
    const service = new OutlinerService(db), sync = new SyncService(db)
    const workspace = service.createWorkspace("Keep")
    const item = service.createNode({ parentId: workspace.rootNodeId, title: "Old" })
    const old = snapshot(db)
    service.deleteNode(item.id)
    const trash = snapshot(db)
    service.emptyRecycleBin()
    const cloud = snapshot(db)
    db.exec("DELETE FROM sync_deletions")
    const reused = structuredClone(old)
    reused.nodes.find(row => row.id === item.id)!.created_at = "different"
    for (const history of [[old], [old, cloud, trash], [reused, trash], [trash]]) {
      indexArchiveVersions(db, history, cloud, removedAt)
      expect(sync.deletions().removals).toHaveLength(0)
    }
    replaceSnapshot(db, old)
    indexArchiveVersions(db, [old, trash], cloud, removedAt)
    expect(sync.deletions().removals).toHaveLength(0)
  } finally { db.close() }
})
