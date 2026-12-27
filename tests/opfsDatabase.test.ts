import initSqlJs from "sql.js"
import { describe, expect, it, vi } from "vitest"
import { migrate, SCHEMA_VERSION } from "../src/backend/shared/schema.js"
import { OutlinerService } from "../src/backend/services/outliner.js"
import { sqlJsAdapter } from "../src/web/sqlJsAdapter"
import { blockSize, type Head } from "../src/web/databaseBlocks"
import { PageFile, openPages, reconcile, type SyncFile } from "../src/web/opfsDatabase"

class MemoryFile implements SyncFile {
  data = new Uint8Array()
  written = 0
  flushes = 0
  getSize() { return this.data.length }
  truncate(length: number) {
    const data = new Uint8Array(length)
    data.set(this.data.subarray(0, length))
    this.data = data
  }
  read(bytes: Uint8Array, { at }: { at: number }) {
    const source = this.data.subarray(at, at + bytes.length)
    bytes.set(source)
    return source.length
  }
  write(bytes: Uint8Array, { at }: { at: number }) {
    if (at + bytes.length > this.data.length) this.truncate(at + bytes.length)
    this.data.set(bytes, at)
    this.written += bytes.length
    return bytes.length
  }
  flush() { this.flushes++ }
  close() {}
}

function manifest(length: number): Head {
  return { format: "sqlite-blocks-v1", generation: "before", metadata: "base",
    schemaVersion: SCHEMA_VERSION, length, versions: Array(Math.ceil(length / blockSize)).fill("before") }
}

describe("OPFS SQLite working copy", () => {
  it("repairs speculative data and stale tails without rewriting identical blocks", () => {
    const file = new MemoryFile()
    const bytes = new Uint8Array(2 * blockSize + 17).fill(42)
    reconcile(file, bytes)
    file.truncate(bytes.length + 30)
    file.data[blockSize + 1] = 0
    file.written = 0
    reconcile(file, bytes)
    expect(file.written).toBe(blockSize)
    expect(Buffer.compare(file.data, bytes)).toBe(0)
    reconcile(file, bytes)
    expect(file.written).toBe(blockSize)
  })

  it("collects crossing, repeated and sparse writes, then drops truncated tails", () => {
    const file = new MemoryFile()
    file.truncate(blockSize * 3)
    const pages = new PageFile(file)
    const initial = manifest(file.getSize())
    pages.write(blockSize - 1, Uint8Array.of(1, 2))
    pages.write(blockSize, Uint8Array.of(3))
    pages.write(blockSize * 4, Uint8Array.of(4))
    const update = pages.finish(initial)
    expect(update.blocks.map(b => b.index)).toEqual([0, 1, 4, 3])
    expect(update.blocks[1].bytes[0]).toBe(3)
    expect(update.head.versions[2]).toBe("before")
    pages.truncate(blockSize + 5)
    const smaller = pages.finish(update.head)
    expect(smaller.head.versions).toHaveLength(2)
    expect(smaller.blocks.map(b => b.bytes.length)).toEqual([5])
    expect(pages.finish(smaller.head).blocks).toEqual([])
  })

  it("shares adjacent reads, invalidates on write and zero-fills reads past EOF", () => {
    const file = new MemoryFile()
    file.truncate(blockSize)
    const pages = new PageFile(file)
    const reads = vi.spyOn(file, "read")
    const result = new Uint8Array(4096)
    pages.read(0, result)
    pages.read(4096, result)
    expect(reads).toHaveBeenCalledTimes(1)
    pages.write(4096, Uint8Array.of(28))
    pages.read(4096, result)
    expect(result[0]).toBe(28)
    pages.truncate(4097)
    result.fill(255)
    expect(pages.read(4096, result)).toBe(1)
    expect(result[0]).toBe(28)
    expect(result[1]).toBe(0)
    expect(pages.read(8192, result)).toBe(0)
    expect(result[0]).toBe(0)
  })

  it("rejects partial I/O instead of issuing an incomplete block update", () => {
    const file = new MemoryFile()
    const pages = new PageFile(file)
    file.truncate(4096)
    pages.write(0, Uint8Array.of(42))
    vi.spyOn(file, "read").mockReturnValue(100)
    expect(() => pages.finish(manifest(4096))).toThrow("Incomplete OPFS read")
    expect(pages.failed).toBe(true)
    vi.spyOn(file, "write").mockReturnValue(0)
    expect(() => reconcile(file, new Uint8Array(4097))).toThrow("Incomplete OPFS write")
  })

  it("reopens SQL.js data in native SQLite and reproduces edits and undo byte for byte", async () => {
    const SQL = await initSqlJs()
    const db = new SQL.Database()
    const sql = sqlJsAdapter(db)
    migrate(sql)
    const service = new OutlinerService(sql)
    const workspace = service.ensureTodayWorkspace()
    const node = service.createNode({ parentId: workspace.rootNodeId, title: "旧标题" })
    service.createNode({ parentId: workspace.rootNodeId, title: "Unchanged", body: "A".repeat(250000) })
    let committed = db.export()
    db.close()
    let head = manifest(committed.length)
    const file = new MemoryFile()
    const dir = { getFileHandle: async () => ({ createSyncAccessHandle: async () => file }) }
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }),
      estimate: async () => ({}) } })
    let native: Awaited<ReturnType<typeof openPages>>
    try {
      native = await openPages("notes", committed)
      if (!native) throw new Error("SQLite VFS unavailable")
      expect(native.sql.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1)
      const writer = new OutlinerService(native.sql)
      native.sql.exec("PRAGMA query_only=OFF")
      const commit = (title: string) => {
        const update = native!.pages.finish(head)
        const bytes = new Uint8Array(update.head.length)
        bytes.set(committed.subarray(0, bytes.length))
        for (const block of update.blocks) bytes.set(block.bytes, block.index * blockSize)
        expect(Buffer.compare(bytes, file.data)).toBe(0)
        const check = new SQL.Database(bytes)
        try {
          expect(check.exec("PRAGMA integrity_check")[0].values).toEqual([["ok"]])
          expect(check.exec("PRAGMA foreign_key_check")).toEqual([])
          expect(new OutlinerService(sqlJsAdapter(check)).getNode(node.id).title).toBe(title)
        } finally { check.close() }
        committed = bytes
        head = update.head
      }
      writer.updateNode(node.id, { title: "新标题", body: "Large edit".repeat(12000) })
      commit("新标题")
      writer.undoOutline(workspace.id)
      commit("旧标题")
      writer.redoOutline(workspace.id)
      commit("新标题")
      expect(file.flushes).toBeGreaterThan(1)
    } finally {
      native?.close()
      vi.unstubAllGlobals()
    }
  })
})
