import initSqlJs from "sql.js"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { OutlinerService } from "../src/backend/services/outliner.js"
import { migrate } from "../src/backend/shared/schema.js"
import { snapshot } from "../src/backend/shared/sync.js"
import { canonicalSnapshot } from "../src/backend/shared/syncProtocol.js"
import { databaseTasks, digestSnapshot } from "../src/web/databaseTasks"
import * as local from "../src/web/localDatabase"
import { sqlJsAdapter } from "../src/web/sqlJsAdapter"

beforeAll(async () => {
  // Use the real WASM engine without a browser URL for the runtime.
  const SQL = await initSqlJs()
  const open = vi.spyOn(local, "openLocal").mockImplementation(async bytes => {
    const db = new SQL.Database(bytes)
    db.run("PRAGMA foreign_keys = ON;")
    const sql = sqlJsAdapter(db)
    migrate(sql)
    return { db, sql }
  })
  return () => { open.mockRestore() }
})

async function fixture() {
  const { db, sql } = await local.openLocal()
  try {
    const service = new OutlinerService(sql)
    const parentId = service.ensureTodayWorkspace().rootNodeId
    const a = service.createNode({ parentId, title: "First" })
    const b = service.createNode({ parentId, title: "Second" })
    return { a, b, base: snapshot(sql), bytes: db.export() }
  } finally { db.close() }
}

describe("offline database tasks", () => {
  it("isolates failed reads and detects a stale draft without changing the input", async () => {
    const { a, bytes, base } = await fixture()
    const draft = { owner: "tab", id: "d", nodeId: a.id, field: "title" as const, expected: "First",
      value: "Edited", updatedAt: "now", version: "v" }
    const saved = await databaseTasks.draft(bytes, draft)
    expect(saved.bytes).toBeDefined()
    expect(await databaseTasks.status(bytes, base, true)).toBe(0)
    expect(await databaseTasks.status(saved.bytes!, base, true)).toBe(1)
    const [missing, edited] = await databaseTasks.read(saved.bytes!, ["/api/nodes/absent", `/api/nodes/${a.id}`])
    expect(missing.ok).toBe(false)
    expect(edited).toMatchObject({ ok: true, value: { title: "Edited" } })
    expect(await databaseTasks.draft(saved.bytes!, draft)).toEqual({})
    expect(await databaseTasks.draft(saved.bytes!, { ...draft, value: "Stale" })).toEqual({ conflict: "Edited" })
  })

  it("keeps edits made during a sync and backs up the pre-merge contents", async () => {
    const { a, b, base, bytes } = await fixture()
    const initial = await databaseTasks.prepare(bytes, base)
    expect(initial).toEqual({ changes: [], data: undefined })
    const remote = structuredClone(base)
    remote.nodes.find(row => row.id === b.id)!.title = "From cloud"
    const pending = await databaseTasks.write(bytes, "PATCH", `/api/nodes/${a.id}`, { title: "Local" })
    const result = await databaseTasks.apply(pending.bytes, remote, initial.data ?? base, initial.changes)
    const inFlight = await databaseTasks.apply(pending.bytes, remote, new Blob([JSON.stringify(base)]), [])
    expect(inFlight.pending).toBe(1)
    expect(inFlight.backup).toEqual(result.backup)
    expect(result.pending).toBe(1)
    expect(result.backup?.nodes.find(row => row.id === a.id)?.title).toBe("Local")
    expect(result.backup?.nodes.find(row => row.id === b.id)?.title).toBe("Second")
    const next = await databaseTasks.prepare(result.bytes!, remote)
    expect(next.changes).toMatchObject([{ after: { id: a.id, title: "Local" } }])
    const removed = { ...base, nodes: base.nodes.filter(row => row.id !== b.id) }
    const blocked = await databaseTasks.apply(bytes, removed, base, [])
    expect(blocked.conflicts?.length).toBeGreaterThan(0)
    expect(blocked.bytes).toBeUndefined()
  })

  it("only reports an unchanged delta after verifying the baseline and revision", async () => {
    const { base } = await fixture()
    const revision = await digestSnapshot(canonicalSnapshot(base))
    const delta = { version: 2 as const, changes: [], baseRevision: revision, revision }
    expect(await databaseTasks.decode(delta, structuredClone(base), revision)).toBeNull()
    const packed = new Blob([JSON.stringify(base)])
    expect(await databaseTasks.decode(delta, packed, revision)).toBeNull()
    expect(await databaseTasks.decode(delta, packed, revision, true)).toMatchObject({ data: base, revision })
    await expect(databaseTasks.decode({ ...delta, revision: "bad" }, packed, revision)).rejects.toThrow("checksum")
    await expect(databaseTasks.decode({ ...delta, revision: "bad" }, base, revision)).rejects.toThrow("checksum")
  })
})
