import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"
import { openDatabase } from "../src/backend/db/database.js"
import { OutlinerService } from "../src/backend/services/outliner.js"
import { SyncService } from "../src/backend/services/sync.js"
import { changesBetween, replaceSnapshot, snapshot, SyncConflict } from "../src/backend/shared/sync.js"

function permutations(ids: number[]): number[][] {
  if (!ids.length) return [[]]
  return ids.flatMap(id => permutations(ids.filter(n => n !== id)).map(rest => [id, ...rest]))
}

const orders = permutations([0, 1, 2, 3])
for (const order of orders) {
  it(`converges for four offline replicas in order ${order.join("-")} with restart and out-of-order retries`, () => {
    const db = openDatabase(":memory:")
    try {
      const service = new OutlinerService(db)
      const ws = service.createWorkspace("Offline")
      const node = service.createNode({ parentId: ws.rootNodeId, title: "Original" })
      const base = snapshot(db)
      const patches = [{ title: "手机 📝" }, { body: "第一行\nSecond line" }, { done: true }, { dueDate: "2027-05-01" }]
      const clients = patches.map((patch, index) => {
        const copy = openDatabase(":memory:")
        try {
          replaceSnapshot(copy, base)
          const local = new OutlinerService(copy)
          local.updateNode(node.id, patch)
          const child = local.createNode({ parentId: node.id, title: "Shared title" })
          local.createNode({ parentId: child.id, title: String(index) })
          local.setNodeTag(child.id, "Shared tag")
          return { id: child.id, batch: { batchId: randomUUID(), deviceId: randomUUID(), changes: changesBetween(base, snapshot(copy)) } }
        } finally { copy.close() }
      })
      for (const id of order) new SyncService(db).push(clients[id].batch)
      const sync = new SyncService(db)
      const expected = sync.pull()
      for (const id of [...order].reverse()) {
        expect(sync.settle(clients[id].batch.batchId).applied).toBe(true)
        expect(sync.push(clients[id].batch)).toEqual(expected)
      }
      expect(service.getNode(node.id)).toMatchObject(Object.assign({}, ...patches))
      expect(service.listChildren(node.id).map(n => n.position)).toEqual([0, 1, 2, 3])
      expect(expected.data.tags).toHaveLength(1)
      clients.forEach(({ id }, i) => {
        expect(service.listChildren(id).map(n => n.title)).toEqual([String(i)])
        expect(service.listNodeTags(id).map(t => t.name)).toEqual(["Shared tag"])
      })
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
    } finally { db.close() }
  })
}

for (const field of ["title", "body", "knowledge", "due_date"] as const) {
  for (const reverse of [false, true]) {
    it(`rolls back competing ${field} edits including unrelated writes, reverse=${reverse}`, () => {
      const db = openDatabase(":memory:")
      try {
        const service = new OutlinerService(db)
        const sync = new SyncService(db)
        const ws = service.createWorkspace("Conflict")
        const note = service.createNode({ parentId: ws.rootNodeId, title: "Note" })
        const base = snapshot(db)
        const batches = [1, 2].map(index => {
          const local = structuredClone(base)
          local.nodes.find(r => r.id === note.id)![field] = field === "due_date" ? `2027-03-0${index}` : `trial ${index}`
          local.workspaces[0].icon = index === 1 ? "home" : "book"
          if (index === (reverse ? 2 : 1)) local.workspaces[0].icon = base.workspaces[0].icon
          return { batchId: randomUUID(), changes: changesBetween(base, local) }
        })
        if (reverse) batches.reverse()
        const committed = sync.push(batches[0])
        expect(() => sync.push(batches[1])).toThrow(SyncConflict)
        expect(sync.pull()).toEqual(committed)
        expect(sync.settle(batches[1].batchId).applied).toBe(false)
      } finally { db.close() }
    })
  }
}
