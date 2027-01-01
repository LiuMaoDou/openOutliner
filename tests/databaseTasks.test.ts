import initSqlJs from "sql.js"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { OutlinerService } from "../src/backend/services/outliner.js"
import { migrate } from "../src/backend/shared/schema.js"
import { snapshot } from "../src/backend/shared/sync.js"
import { canonicalSnapshot } from "../src/backend/shared/syncProtocol.js"
import { databaseTasks, digestSnapshot } from "../src/web/databaseTasks"
import * as storage from "../src/web/storageHealth"
import { SCHEMA_VERSION } from "../src/backend/shared/schema.js"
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
    const inFlight = await databaseTasks.apply(pending.bytes, remote, JSON.stringify(base), [])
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

  it("reuses clean comparisons only for matching SQLite and baseline contents", async () => {
    const { a, base, bytes } = await fixture()
    const revision = await digestSnapshot(canonicalSnapshot(base))
    const state = { base, bytes, revision, schemaVersion: SCHEMA_VERSION }
    const close = vi.fn()
    const openStore = vi.spyOn(storage, "openStore").mockResolvedValue({ close } as unknown as IDBDatabase)
    const read = vi.spyOn(storage, "readRecords").mockImplementation(async () => ({
      state: structuredClone(state), commits: ["restored"]
    }))
    const prepare = vi.spyOn(databaseTasks, "prepare")
    try {
      const name = "test"
      expect((await databaseTasks.storedSync(name))?.changes).toEqual([])
      expect(await databaseTasks.storedStatus(name)).toEqual({ pending: 0, commits: ["restored"] })
      expect((await databaseTasks.storedSync(name))?.changes).toEqual([])
      expect(prepare).toHaveBeenCalledTimes(1)
      // A different tab changes the database during the fetch. The cloud
      // revision is still identical, and so is the original baseline.
      state.bytes = (await databaseTasks.write(bytes, "PATCH", `/api/nodes/${a.id}`, { title: "Offline" })).bytes
      expect((await databaseTasks.storedStatus(name))?.pending).toBe(1)
      expect((await databaseTasks.storedSync(name))?.changes).toMatchObject([{ after: { title: "Offline" } }])
      state.bytes = bytes
      await databaseTasks.storedSync(name)
      state.base.nodes.find(row => row.id === a.id)!.body = "Changed baseline"
      expect((await databaseTasks.storedStatus(name))?.pending).toBe(1)
      expect((await databaseTasks.storedSync(name))?.changes).toHaveLength(1)
      expect(read).toHaveBeenCalledTimes(8)
      expect(close).toHaveBeenCalledTimes(8)
    } finally {
      prepare.mockRestore()
      read.mockRestore()
      openStore.mockRestore()
    }
  })

  it("only reports an unchanged delta after verifying the baseline and revision", async () => {
    const { base } = await fixture()
    const revision = await digestSnapshot(canonicalSnapshot(base))
    const delta = { version: 2 as const, changes: [], baseRevision: revision, revision }
    expect(await databaseTasks.decode(delta, structuredClone(base), revision)).toBeNull()
    const packed = JSON.stringify(base)
    expect(await databaseTasks.decode(delta, packed, revision)).toBeNull()
    const copy = packed.slice()
    const parse = vi.spyOn(JSON, "parse")
    try {
      const decoded = await databaseTasks.decode(delta, copy, revision)
      expect(parse).not.toHaveBeenCalledWith(copy)
      expect(decoded).toBeNull()
    } finally { parse.mockRestore() }
    const changed = structuredClone(base)
    changed.nodes[0].title = "Edit in another tab"
    await expect(databaseTasks.decode(delta, JSON.stringify(changed), revision)).rejects.toThrow("baseline")
    await expect(databaseTasks.decode({ ...delta, baseRevision: "bad" }, copy, revision)).rejects.toThrow("baseline")
    const deletion = { table: "nodes" as const, key: "missing", before: base.nodes[0], after: null }
    await expect(databaseTasks.decode({ ...delta, changes: [deletion] }, copy, revision)).rejects.toThrow("mismatch")
    expect(await databaseTasks.decode(delta, packed, revision, true)).toMatchObject({ data: base, revision })
    await expect(databaseTasks.decode({ ...delta, revision: "bad" }, packed, revision)).rejects.toThrow("checksum")
    await expect(databaseTasks.decode({ ...delta, revision: "bad" }, base, revision)).rejects.toThrow("checksum")
  })
})

it("reuses only exact committed read copies and falls back for detached or old stores", async () => {
  const { a, base, bytes } = await fixture()
  const edited = await databaseTasks.write(bytes, "PATCH", `/api/nodes/${a.id}`, { title: "Other tab" })
  const state = { bytes, base, schemaVersion: SCHEMA_VERSION, revision: "same", detached: false }
  const close = vi.fn()
  const openStore = vi.spyOn(storage, "openStore").mockResolvedValue({ close } as unknown as IDBDatabase)
  const read = vi.spyOn(storage, "readRecords").mockImplementation(async () => ({
    state: structuredClone(state), commits: ["restored"]
  }))
  const query = () => databaseTasks.storedRead("test", [`/api/nodes/${a.id}`, "/api/nodes/missing"])
  try {
    vi.mocked(local.openLocal).mockClear()
    expect(await query()).toMatchObject({ commits: ["restored"], results: [
      { ok: true, value: { title: "First" } }, { ok: false }
    ] })
    await query()
    expect(local.openLocal).toHaveBeenCalledTimes(1)
    state.bytes = edited.bytes
    expect((await query())?.results[0]).toMatchObject({ value: { title: "Other tab" } })
    expect(local.openLocal).toHaveBeenCalledTimes(2)
    state.detached = true
    expect(await query()).toBeUndefined()
    state.detached = false
    state.schemaVersion--
    expect(await query()).toBeUndefined()
    expect(close).toHaveBeenCalledTimes(5)
    expect(await databaseTasks.status(edited.bytes, base, true)).toBe(1)
  } finally {
    read.mockRestore()
    openStore.mockRestore()
  }
})

it("uses only committed block generations for repeated drafts, stale writes and pending counts", async () => {
  const { a, b, base, bytes } = await fixture()
  const { blockSize } = await import("../src/web/databaseBlocks")
  const head = { format: "sqlite-blocks-v1", metadata: "m", generation: "first", length: bytes.length,
    versions: Array(Math.ceil(bytes.length / blockSize)).fill("first"), schemaVersion: SCHEMA_VERSION }
  const state = { base, bytes, revision: "same", schemaVersion: SCHEMA_VERSION }
  const records = { head, state, commits: [] }
  const open = vi.spyOn(storage, "openStore").mockResolvedValue({ close() {} } as IDBDatabase)
  const read = vi.spyOn(storage, "readRecords").mockImplementation(async () => structuredClone(records))
  const name = "incremental"
  const save = (nodeId: string, expected: string, value: string) => databaseTasks.storedMutation(name, {
    draft: { owner: "tab", id: "draft", field: "title", version: "v", updatedAt: "now", nodeId, expected, value }
  })
  const commit = async (id: string, before: string, after: string) => {
    const update = (await save(id, before, after))!.update!
    const next = new Uint8Array(update.head.length)
    next.set(state.bytes.subarray(0, next.length))
    for (const { index, bytes } of update.blocks) next.set(bytes, index * blockSize)
    state.bytes = next
    records.head = update.head
    expect((await databaseTasks.storedStatus(name))?.pending).toBe(await databaseTasks.status(next, base, false))
  }
  try {
    // Simulate a quota error by dropping a prepared update.
    expect((await save(a.id, "First", "Never committed"))?.update).toBeDefined()
    expect((await databaseTasks.storedRead(name, [`/api/nodes/${a.id}`]))?.results[0])
      .toMatchObject({ ok: true, value: { title: "First" } })
    await commit(a.id, "First", "One")
    await commit(a.id, "One", "Two")
    expect(await save(a.id, "One", "Stale")).toMatchObject({ conflict: "Two" })
    await commit(b.id, "Second", "Three")
    await commit(b.id, "Three", "Four")
    expect((await databaseTasks.storedSync(name))?.changes).toHaveLength(2)
  } finally {
    open.mockRestore()
    read.mockRestore()
  }
})
