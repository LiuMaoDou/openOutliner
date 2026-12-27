import { SCHEMA_VERSION } from "../backend/shared/schema.js"
import type { StoredState } from "../backend/shared/storedState.js"

// Only the local IndexedDB envelope changes. A legacy client sees no bytes
// on the head and stops instead of opening an outdated SQLite checkpoint.
const format = "sqlite-blocks-v1"
const metadataKey = "sqlite-metadata"
const blockKey = "sqlite-block"
export const blockSize = 64 * 1024
export interface Head {
  format: typeof format
  generation: string
  metadata: string
  schemaVersion: number
  length: number
  versions: string[]
  // UI hint only. A new generation automatically invalidates it.
  cleanGeneration?: string
}
interface Block { index: number; version: string; bytes: Uint8Array }
export interface BlockUpdate {
  previous: string
  head: Head
  blocks: { index: number; bytes: Uint8Array }[]
}

function requireValid(valid: unknown): asserts valid {
  if (!valid) throw new Error("本机数据库分块缺失或版本不匹配，已停止读写。")
}

export function parseHead(value: unknown): Head | undefined {
  if (!value || typeof value !== "object" || !("format" in value)) return
  const head = value as Head
  requireValid(head.format === format && typeof head.generation === "string" && typeof head.metadata === "string" &&
    Number.isSafeInteger(head.length) && head.length > 0 && Array.isArray(head.versions) &&
    head.versions.length === Math.ceil(head.length / blockSize) && head.versions.every(v => typeof v === "string"))
  return head
}

export function differs(before: Uint8Array, after: Uint8Array) {
  if (before.length !== after.length) return true
  const words = (before.byteOffset | after.byteOffset) % 4 === 0 ? Math.floor(after.length / 4) : 0
  if (words) {
    const a = new Uint32Array(before.buffer, before.byteOffset, words)
    const b = new Uint32Array(after.buffer, after.byteOffset, words)
    for (let i = 0; i < words; i++) if (a[i] !== b[i]) return true
  }
  for (let i = words * 4; i < after.length; i++) if (before[i] !== after[i]) return true
  return false
}

// Compare every byte, including SQLite's header, indexes and undo history.
// Use slice for changed blocks: structured cloning a view copies its entire buffer.
export function diffBlocks(old: Head, before: Uint8Array, after: Uint8Array): BlockUpdate {
  requireValid(before.length === old.length && after.length > 0)
  const generation = crypto.randomUUID()
  const versions = old.versions.slice(0, Math.ceil(after.length / blockSize))
  const blocks: BlockUpdate["blocks"] = []
  for (let start = 0; start < after.length; start += blockSize) {
    const end = start + blockSize
    if (differs(before.subarray(start, end), after.subarray(start, end))) {
      const index = start / blockSize
      versions[index] = generation
      blocks.push({ index, bytes: after.slice(start, end) })
    }
  }
  return { previous: old.generation, head: { ...old, generation, length: after.length, versions }, blocks }
}

function removeBlocks(records: IDBObjectStore, start = 0) {
  records.delete(IDBKeyRange.bound([blockKey, start], [blockKey, Infinity]))
}

export function putState(records: IDBObjectStore, state: StoredState & { detached?: boolean }, unchanged?: Head, synced = false) {
  if (state.bytes.byteLength < 1024 * 1024 || state.conflict || state.detached || state.schemaVersion !== SCHEMA_VERSION) {
    removeBlocks(records)
    records.delete(metadataKey)
    records.put(state, "current")
    return false
  }
  const { bytes, ...metadata } = state
  const generation = crypto.randomUUID()
  const cleanGeneration = synced ? generation : undefined
  const versions: string[] = []
  records.put({ version: generation, metadata }, metadataKey)
  // Sync may acknowledge local changes without changing SQLite at all.
  if (unchanged) {
    requireValid(unchanged.length === bytes.length)
    records.put({ ...unchanged, generation, metadata: generation, cleanGeneration }, "current")
    return true
  }
  removeBlocks(records)
  for (let offset = 0; offset < bytes.length; offset += blockSize) {
    const block = bytes.slice(offset, offset + blockSize)
    records.put({ index: versions.length, version: generation, bytes: block }, [blockKey, versions.length])
    versions.push(generation)
  }
  records.put({ format, generation, metadata: generation, cleanGeneration, schemaVersion: SCHEMA_VERSION,
    length: bytes.length, versions } satisfies Head, "current")
  return true
}

// The caller holds the Web Lock. Recheck the generation inside the same
// readwrite transaction so a stale result can never overwrite a newer head.
export function putUpdate(records: IDBObjectStore, update: BlockUpdate, abort: (error: unknown) => void) {
  const current = records.get("current")
  current.onsuccess = () => {
    try {
      const previous = parseHead(current.result)
      const { head, blocks } = update
      requireValid(previous && previous.generation === update.previous && previous.metadata === head.metadata)
      if (previous.versions.length > head.versions.length) removeBlocks(records, head.versions.length)
      for (const { index, bytes } of blocks) {
        records.put({ index, version: head.generation, bytes }, [blockKey, index])
      }
      records.put(head, "current")
    } catch (error) { abort(error) }
  }
}

// Queue all reads synchronously from the head's success callback. No await
// between requests: some browsers auto-commit inactive transactions.
export function readBlocks(records: IDBObjectStore, head: Head, imageOnly: boolean, cached?: Uint8Array) {
  const metadata = imageOnly ? undefined : records.get(metadataKey)
  const bytes = cached ?? new Uint8Array(head.length)
  let received = cached ? head.versions.length : 0
  // Bound each result set to 2 MiB. A single getAll for the entire
  // database would retain a second full image until assembly completes.
  const batchSize = 32
  for (let start = 0; !cached && start < head.versions.length; start += batchSize) {
    const end = Math.min(start + batchSize, head.versions.length)
    const request = records.getAll(IDBKeyRange.bound([blockKey, start], [blockKey, end - 1]))
    request.onsuccess = () => {
      const blocks: Block[] = request.result
      if (blocks.length !== end - start) return
      for (let index = start; index < end; index++) {
        const block = blocks[index - start]
        const offset = index * blockSize
        if (block?.index !== index || block.version !== head.versions[index] || !(block.bytes instanceof Uint8Array) ||
            block.bytes.length !== Math.min(blockSize, head.length - offset)) return
        bytes.set(block.bytes, offset)
        received++
      }
    }
  }
  return () => {
    requireValid(received === head.versions.length && bytes.length === head.length)
    if (!metadata) return { bytes, schemaVersion: head.schemaVersion }
    requireValid(metadata.result?.version === head.metadata && metadata.result.metadata?.schemaVersion === head.schemaVersion)
    return { ...metadata.result.metadata, bytes }
  }
}
