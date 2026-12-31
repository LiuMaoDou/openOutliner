import { createHash, randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { openDatabase } from "../src/backend/db/database.js"
import { OutlinerService } from "../src/backend/services/outliner.js"
import { SyncService } from "../src/backend/services/sync.js"
import { changesBetween, replaceSnapshot, snapshot, SyncConflict, type Snapshot } from "../src/backend/shared/sync.js"
import { archivedContent, deletionPlan, recoveryItems, restoreSelected, verifiedMerge, type DeletionLog } from "../src/web/deletionReview.js"

const digest = async (value: string) => createHash("sha256").update(value).digest("hex")
function fixture() {
  const db = openDatabase(":memory:")
  const service = new OutlinerService(db), sync = new SyncService(db)
  const keep = service.createWorkspace("Keep")
  const workspace = service.createWorkspace("Old")
  const sub = service.createWorkspace("Nested", undefined, null, workspace.id)
  const first = service.createNode({ parentId: sub.rootNodeId, title: "A" })
  const second = service.createNode({ parentId: sub.rootNodeId, title: "B" })
  const other = service.createNode({ parentId: keep.rootNodeId, title: "Original" })
  service.setNodeTag(first.id, "test")
  const base = snapshot(db)
  const log = () => sync.deletions() as DeletionLog
  return { db, service, sync, log, base, workspace, keep, sub, first, second, other }
}
const plan = (base: Snapshot, local: Snapshot, cloud: Snapshot) =>
  deletionPlan({ base, local, cloud, reasons: [], canMerge: true })!

describe("server deletion receipts and offline review", () => {
  it("records only removed identities, survives a retry and invalidates on reinsertion", async () => {
    const { db, sync, log, base, workspace, service } = fixture()
    try {
      service.deleteWorkspace(workspace.id)
      const removed = sync.pull()
      expect(log().removals).toHaveLength(6)
      expect(log().removals.every(r => r.source === "server")).toBe(true)
      replaceSnapshot(db, base)
      expect(log().removals).toEqual([])
      const deviceId = randomUUID()
      const payload = { deviceId, changes: changesBetween(base, removed.data) }
      sync.push(payload)
      const firstLog = log()
      expect(firstLog.revision).toBe(removed.revision)
      expect(firstLog.removals).toHaveLength(6)
      expect(firstLog.removals.every(r => r.device_id === deviceId && r.source === "sync")).toBe(true)
      sync.push(payload)
      expect(log()).toEqual(firstLog)
      expect((await verifiedMerge(base, base, removed.data, log(), digest))?.verified).toHaveLength(6)
      sync.push({ changes: changesBetween(removed.data, base) })
      expect(log().removals).toEqual([])
      replaceSnapshot(db, removed.data)
      expect(await verifiedMerge(base, base, removed.data, log(), digest)).toBeUndefined()
    } finally { db.close() }
  })

  it("requires a complete receipt set, matching lifetime, unchanged local rows and archived content", async () => {
    const { db, service, base, workspace, log, first } = fixture()
    try {
      service.deleteWorkspace(workspace.id)
      const cloud = snapshot(db)
      const verify = (proof: DeletionLog, local = base) => verifiedMerge(base, local, cloud, proof, digest)
      const incomplete = log()
      incomplete.removals.pop()
      expect(await verify(incomplete)).toBeUndefined()
      const stale = log()
      stale.removals[0].created_at += "x"
      expect(await verify(stale)).toBeUndefined()
      const edited = structuredClone(base)
      edited.nodes.find(n => n.id === first.id)!.title = "offline edit"
      expect(await verify(log(), edited)).toBeUndefined()
      const archive = log()
      for (const receipt of archive.removals) {
        receipt.source = "archive"
        receipt.archive_digest = await digest(archivedContent(base[receipt.object_type].find(row => row.id === receipt.object_id)!))
      }
      expect((await verify(archive))?.verified).toHaveLength(6)
      const pending = structuredClone(base)
      const survivor = pending.nodes.find(node => node.parent_id && cloud.nodes.some(row => row.id === node.id))!
      survivor.title = "New unrelated edit"
      const result = await verify(archive, pending)
      expect(result?.pending).toBe(1)
      expect(result?.merged.nodes.find(node => node.id === survivor.id)?.title).toBe(survivor.title)
      archive.removals[0].archive_digest = "wrong"
      expect(await verify(archive)).toBeUndefined()
    } finally { db.close() }
  })

  it("preserves moved nodes, ancestors, metadata and edits outside a selected branch", () => {
    const { db, service, base, first, second, workspace, keep, other } = fixture()
    try {
      service.moveNodesToWorkspace([second.id], keep.id)
      service.updateNode(second.id, { title: "Moved on server" })
      service.deleteWorkspace(workspace.id)
      const cloud = snapshot(db), local = structuredClone(base)
      local.nodes.find(n => n.id === first.id)!.title = "Edited offline"
      local.nodes.find(n => n.id === other.id)!.title = "Independent edit"
      const review = plan(base, local, cloud)
      expect(review.side).toBe("local")
      expect(review.items).toHaveLength(3)
      for (const pick of [review.items[0], review.items[2]]) {
        const merged = restoreSelected(review.source, review.merged, new Set([pick.key]))
        replaceSnapshot(db, merged)
        expect(service.getNode(first.id).title).toBe("Edited offline")
        expect(service.getNode(other.id).title).toBe("Independent edit")
        expect(service.getNode(second.id)).toMatchObject({ workspaceId: keep.id, title: "Moved on server" })
        expect(snapshot(db).node_tags).toEqual(base.node_tags)
      }
      expect(review.merged.nodes.find(row => row.id === first.id)).toBeUndefined()
    } finally { db.close() }
  })

  it("includes an offline addition under a deleted ancestor without reviving its siblings", () => {
    const { db, base, service, first, second, workspace } = fixture()
    try {
      const child = service.createNode({ parentId: first.id, title: "Offline addition" })
      const local = snapshot(db)
      replaceSnapshot(db, base)
      service.deleteWorkspace(workspace.id)
      const review = plan(base, local, snapshot(db))
      const pick = review.items.find(item => item.label.includes("Offline addition"))!
      const target = restoreSelected(local, review.merged, new Set([pick.key]))
      replaceSnapshot(db, target)
      expect(service.getNode(child.id).parentId).toBe(first.id)
      expect(target.nodes.some(row => row.id === second.id)).toBe(false)
    } finally { db.close() }
  })

  it("never stamps failed deletes and handles delete versus edit in either direction", () => {
    const { db, service, sync, log, base, first } = fixture()
    try {
      service.deleteNode(first.id)
      const trash = snapshot(db)
      expect(log().removals).toHaveLength(0)
      expect(recoveryItems(base, trash)).toEqual([])
      expect(recoveryItems(base, trash, true)).toHaveLength(1)
      service.emptyRecycleBin()
      expect(log().removals).toHaveLength(1)
      const purged = snapshot(db)
      replaceSnapshot(db, base)
      service.updateNode(first.id, { title: "Concurrent" })
      const edited = snapshot(db)
      for (const target of [trash, purged]) {
        expect(() => sync.push({ changes: changesBetween(base, target) })).toThrow(SyncConflict)
        expect(log().removals).toHaveLength(0)
        for (const review of [plan(base, target, edited), plan(base, edited, target)]) {
          const merged = restoreSelected(review.source, review.merged, new Set([review.items[0].key]), true)
          expect(merged.nodes.find(n => n.id === first.id)).toMatchObject({ title: "Concurrent", deleted_at: null })
        }
      }
    } finally { db.close() }
  })
})
