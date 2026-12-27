import { describe, expect, it, vi } from "vitest"
import { blockSize, diffBlocks, parseHead, readBlocks, type Head } from "../src/web/databaseBlocks"
import { SCHEMA_VERSION } from "../src/backend/shared/schema.js"

function manifest(length: number): Head {
  return {
    format: "sqlite-blocks-v1", metadata: "metadata", generation: "original", length,
    versions: Array(Math.ceil(length / blockSize)).fill("original"), schemaVersion: SCHEMA_VERSION
  }
}

describe("incremental SQLite persistence", () => {
  it.each([0, 1, blockSize - 1, blockSize, blockSize * 2 + 2])("isolates a byte change at %i", index => {
    const bytes = new Uint8Array(2 * blockSize + 3)
    const next = bytes.slice()
    next[index] = 42
    const head = manifest(bytes.length)
    const update = diffBlocks(head, bytes, next)
    expect(update.previous).toBe(head.generation)
    expect(update.head.generation).not.toBe(head.generation)
    expect(update.blocks).toHaveLength(1)
    const [block] = update.blocks
    expect(block.index).toBe(Math.floor(index / blockSize))
    expect(block.bytes.buffer.byteLength).toBe(block.bytes.length)
    expect(block.bytes[index % blockSize]).toBe(42)
    expect(bytes[index]).toBe(0)
    expect(head.versions.every(v => v === "original")).toBe(true)
    expect(update.head.versions[block.index]).toBe(update.head.generation)
  })

  it("reconstructs identical bytes after appending, truncating and reusing blocks", () => {
    let before = new Uint8Array(blockSize)
    let head = manifest(before.length)
    for (const size of [blockSize, blockSize + 1, blockSize * 3, blockSize + 5, blockSize, 137, blockSize * 2]) {
      const after = new Uint8Array(size)
      after.set(before.subarray(0, size))
      after.fill(93, Math.min(before.length, size))
      const update = diffBlocks(head, before, after)
      const rebuilt = new Uint8Array(size)
      rebuilt.set(before.subarray(0, size))
      for (const block of update.blocks) rebuilt.set(block.bytes, block.index * blockSize)
      expect(Buffer.compare(rebuilt, after)).toBe(0)
      expect(parseHead(update.head)?.versions).toHaveLength(Math.ceil(size / blockSize))
      head = update.head
      before = after
    }
  })

  it("rejects incomplete manifests and missing, truncated or mismatched records", () => {
    expect(parseHead({ bytes: new Uint8Array(1) })).toBeUndefined()
    const head = manifest(17)
    expect(() => parseHead({ ...head, versions: [] })).toThrow()
    expect(() => parseHead({ ...head, format: "future" })).toThrow()
    vi.stubGlobal("IDBKeyRange", { bound: vi.fn() })
    try {
      const block = { index: 0, bytes: new Uint8Array(17), version: "original" }
      for (const result of [[], [{ ...block, index: 1 }], [{ ...block, version: "stale" }],
        [{ ...block, bytes: new Uint8Array(16) }]]) {
        const request = { result, onsuccess: () => {} }
        const store = { getAll: () => request } as unknown as IDBObjectStore
        const read = readBlocks(store, head, true)
        request.onsuccess()
        expect(read).toThrow()
      }
    } finally { vi.unstubAllGlobals() }
  })
})
