import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { openDatabase } from "../src/backend/db/database.js"
import { OutlinerService } from "../src/backend/services/outliner.js"
import { SyncService } from "../src/backend/services/sync.js"
import { changesBetween, replaceSnapshot, snapshot, SyncConflict } from "../src/backend/shared/sync.js"
import { decodeEnvelope } from "../src/backend/shared/syncProtocol.js"
import { deletionPlan, restoreSelected } from "../src/web/deletionReview.js"

const digest = async (value: string) => createHash("sha256").update(value).digest("hex")

describe("durable sync receipts", () => {
  it("survives restart, rejects changed payloads and never replays a purged insert", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outline-batch-"))
    const path = join(dir, "test.sqlite")
    let db = openDatabase(path)
    try {
      const service = new OutlinerService(db)
      const workspace = service.createWorkspace("Test")
      const base = snapshot(db)
      const node = service.createNode({ parentId: workspace.rootNodeId, title: "offline" })
      const batch = { batchId: randomUUID(), changes: changesBetween(base, snapshot(db)) }
      replaceSnapshot(db, base)
      const accepted = new SyncService(db).push(batch)
      db.close()
      db = openDatabase(path)
      const server = new SyncService(db)
      expect(server.settle(batch.batchId)).toEqual({
        applied: true, batchId: batch.batchId, hash: await digest(JSON.stringify(batch)), revision: accepted.revision
      })
      expect(() => server.push({ ...batch, changes: [] })).toThrow(SyncConflict)
      const desktop = new OutlinerService(db)
      desktop.updateNode(node.id, { title: "later" })
      expect(server.push(batch).data.nodes.find(r => r.id === node.id)?.title).toBe("later")
      desktop.deleteNode(node.id)
      desktop.emptyRecycleBin()
      const purged = server.pull()
      expect(server.push(batch)).toEqual(purged)
      expect(() => server.push({ ...batch, batchId: randomUUID() })).toThrow(SyncConflict)
      expect(server.pull()).toEqual(purged)
      expect(server.deletions().removals.some(row => row.object_id === node.id)).toBe(true)
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("fences late POSTs and rolls back the data if the receipt cannot commit", () => {
    const db = openDatabase(":memory:")
    try {
      const sync = new SyncService(db)
      const base = sync.pull()
      new OutlinerService(db).createWorkspace("Never committed")
      const batch = { batchId: randomUUID(), changes: changesBetween(base.data, snapshot(db)) }
      replaceSnapshot(db, base.data)
      const fenced = sync.settle(batch.batchId)
      expect(fenced.applied).toBe(false)
      expect(sync.settle(batch.batchId)).toEqual(fenced)
      expect(() => sync.push(batch)).toThrow(SyncConflict)
      db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON sync_batches BEGIN SELECT RAISE(ABORT, 'full disk'); END")
      expect(() => sync.push({ ...batch, batchId: randomUUID() })).toThrow("full disk")
      expect(sync.pull()).toEqual(base)
    } finally { db.close() }
  })

  it("checks the full snapshot on initial load and fallback", async () => {
    const db = openDatabase(":memory:")
    try {
      new OutlinerService(db).createWorkspace("Original")
      const full = new SyncService(db).pull()
      await expect(decodeEnvelope(full, undefined, undefined, digest)).resolves.toEqual(full)
      const bad = structuredClone(full)
      bad.data.workspaces[0].name = "corrupt"
      await expect(decodeEnvelope(bad, undefined, undefined, digest)).rejects.toThrow("checksum")
      await expect(decodeEnvelope(bad, full.data, full.revision, digest)).rejects.toThrow("checksum")
    } finally { db.close() }
  })
})

describe("metadata and subtree deletion", () => {
  for (const edit of ["add tag", "remove tag", "change field"] as const) {
    for (const first of ["delete", "edit"] as const) {
      it(`protects a child against ${edit} with ${first} arriving first`, () => {
        const db = openDatabase(":memory:")
        try {
          const service = new OutlinerService(db), sync = new SyncService(db)
          const workspace = service.createWorkspace("Test")
          const parent = service.createNode({ parentId: workspace.rootNodeId, title: "parent" })
          const child = service.createNode({ parentId: parent.id, title: "child" })
          const tag = service.setNodeTag(child.id, "Priority")
          const field = service.createFieldDefinition({ workspaceId: workspace.id, tagId: tag.id, type: "text", name: "Status" })
          service.setFieldValue(child.id, field.id, "old")
          const base = snapshot(db)
          service.deleteNode(parent.id)
          const trash = snapshot(db)
          replaceSnapshot(db, base)
          if (edit === "add tag") service.setNodeTag(child.id, "new")
          if (edit === "remove tag") service.removeNodeTag(child.id, tag.id)
          if (edit === "change field") service.setFieldValue(child.id, field.id, "offline")
          const edited = snapshot(db)
          const [cloud, local] = first === "delete" ? [trash, edited] : [edited, trash]
          replaceSnapshot(db, cloud)
          expect(() => sync.push({ changes: changesBetween(base, local) })).toThrow(SyncConflict)
          expect(snapshot(db)).toEqual(cloud)
          const plan = deletionPlan({ local, cloud, base, canMerge: true, reasons: [] })!
          const recovered = restoreSelected(plan.source, plan.merged, new Set(plan.items.map(item => item.key)), true)
          const final = sync.push({ changes: changesBetween(cloud, recovered) }).data
          expect(final.node_tags).toEqual(edited.node_tags)
          expect(final.field_values).toEqual(edited.field_values)
          expect(final.nodes.find(n => n.id === child.id)?.deleted_at).toBeNull()
        } finally { db.close() }
      })
    }
  }

  it("keeps the first timestamp for duplicate soft deletes", () => {
    const db = openDatabase(":memory:")
    try {
      const service = new OutlinerService(db), sync = new SyncService(db)
      const ws = service.createWorkspace("Test")
      const node = service.createNode({ parentId: ws.rootNodeId, title: "shared" })
      const base = snapshot(db)
      service.deleteNode(node.id)
      const first = sync.pull()
      const other = structuredClone(first.data)
      other.nodes.find(r => r.id === node.id)!.deleted_at = "2025-01-01T00:00:00Z"
      expect(sync.push({ changes: changesBetween(base, other) })).toEqual(first)
    } finally { db.close() }
  })
})
