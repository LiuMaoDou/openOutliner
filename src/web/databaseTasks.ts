import { OutlinerService } from "../backend/services/outliner.js"
import { dispatch } from "../backend/shared/dispatch.js"
import { applySnapshotChanges, changesBetween, mergeChanges, replaceSnapshot, snapshot, validateTrees,
  type Change, type Snapshot } from "../backend/shared/sync.js"
import { decodeEnvelope, type SyncEnvelope } from "../backend/shared/syncProtocol.js"
import { incomingRemovalConflicts } from "../backend/shared/syncSafety.js"
import { draftPatch, type EditorDraft } from "./editorDrafts"
import { checkLocal, openLocal } from "./localDatabase"
import { needsStoredUpgrade, type StoredState } from "../backend/shared/storedState.js"
import { openStore, readRecords, StorageFailure } from "./storageHealth"

export function digestSnapshot(value: string) {
  return digestBytes(new TextEncoder().encode(value))
}

async function digestBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
}

type Local = Awaited<ReturnType<typeof openLocal>>
async function withDatabase<T>(bytes: Uint8Array | undefined, run: (local: Local) => T) {
  const local = await openLocal(bytes)
  try { return run(local) } finally { local.db.close() }
}

// A Blob can cross the thread boundary without cloning thousands of rows.
// Keep the exact request snapshot even if another tab writes during the fetch.
type Baseline = Snapshot | Blob
async function unpack(base: Baseline) {
  return base instanceof Blob ? JSON.parse(await base.text()) as Snapshot : base
}

async function readActiveStore(name: string) {
  // Only inspect an already initialized store, under the caller's data lock.
  // Restricted worker storage, recovery and schema upgrades use the normal
  // checked page path. Never write or keep a connection open in the worker.
  if (typeof window !== "undefined") return
  try {
    const db = await openStore(name, { existingOnly: true })
    try {
      const { state, commits } = await readRecords<StoredState & { detached?: boolean }>(db)
      if (state?.bytes && !state.conflict && !state.detached && !needsStoredUpgrade(state)) {
        return { state, commits }
      }
    } finally { db.close() }
  } catch { /* Let the page diagnose storage failures or retry on its connection. */ }
}

// A cloud revision alone cannot identify local data. Offline edits can
// change SQLite without changing the revision. Remember only the hashes of
// the last matching pair, never the notes or the database. Every call still
// reads IndexedDB under the data lock, including after a request in flight.
let cleanPair: string | undefined
async function pairKey(state: StoredState, serializedBase: string) {
  if (!(state.bytes.buffer instanceof ArrayBuffer) || state.bytes.byteLength > 16 * 1024 * 1024 ||
      serializedBase.length > 8 * 1024 * 1024) return
  try {
    const bytes = new Uint8Array(state.bytes.buffer, state.bytes.byteOffset, state.bytes.byteLength)
    return await digestBytes(bytes) + ":" + await digestSnapshot(serializedBase)
  } catch { /* Hashing is optional here. Fall back to the SQLite comparison. */ }
}

// Only the caller can commit a write or acknowledge a draft.
export const databaseTasks = {
  async storedStatus(name: string) {
    const records = await readActiveStore(name)
    if (!records) return
    const { state, commits } = records
    const cached = cleanPair
    if (cached && await pairKey(state, JSON.stringify(state.base)) === cached) {
      return { commits, pending: 0 }
    }
    return { commits, pending: await databaseTasks.status(state.bytes, state.base, false) }
  },
  async storedSync(name: string) {
    const records = await readActiveStore(name)
    if (!records) return
    const { state, commits } = records
    const serialized = JSON.stringify(state.base)
    const key = await pairKey(state, serialized)
    const { changes, data } = key && key === cleanPair
      ? { changes: [], data: undefined }
      : await databaseTasks.prepare(state.bytes, state.base)
    cleanPair = changes.length ? undefined : key
    const base = new Blob([serialized])
    return { commits, revision: state.revision, changes, base, data: data ? new Blob([JSON.stringify(data)]) : base }
  },
  read(bytes: Uint8Array, paths: string[]) {
    return withDatabase(bytes, ({ sql }) => {
      const service = new OutlinerService(sql)
      return paths.map(path => {
        try { return { ok: true, value: dispatch(service, "GET", path) } as const }
        catch (error) { return { ok: false, error: error instanceof Error ? error : new Error(String(error)) } as const }
      })
    })
  },
  write(bytes: Uint8Array, method: string, path: string, body: unknown) {
    return withDatabase(bytes, ({ db, sql }) => {
      const result = dispatch(new OutlinerService(sql), method, path, body)
      return { bytes: db.export(), result }
    })
  },
  draft(bytes: Uint8Array, { nodeId, field, expected, value }: EditorDraft) {
    return withDatabase(bytes, ({ db, sql }) => {
      const service = new OutlinerService(sql)
      let current: string | null = null
      try { current = service.getNode(nodeId)[field] ?? "" } catch { /* Deleted node */ }
      if (current === null || (current !== expected && current !== value)) return { conflict: current }
      if (current === value) return {}
      dispatch(service, "PATCH", `/api/nodes/${nodeId}`, draftPatch(field, value))
      return { bytes: db.export() }
    })
  },
  status(bytes: Uint8Array, base: Snapshot, check: boolean) {
    return withDatabase(bytes, ({ sql }) => {
      const local = snapshot(sql)
      if (check) {
        checkLocal(sql)
        validateTrees(local)
        if (!local.workspaces.length && base.workspaces.length) {
          throw new StorageFailure("检查 SQLite", new Error("本机工作区异常缺失"))
        }
      }
      return changesBetween(base, local).length
    })
  },
  prepare(bytes: Uint8Array, base: Snapshot) {
    return withDatabase(bytes, ({ sql }) => {
      const local = snapshot(sql)
      const changes = changesBetween(base, local)
      // With no edits the caller already has this exact baseline.
      return { changes, data: changes.length ? local : undefined }
    })
  },
  async decode(envelope: SyncEnvelope, input: Baseline | undefined, revision: string | undefined, uploaded = false) {
    const base = input && await unpack(input)
    const remote = await decodeEnvelope(envelope, base, revision, digestSnapshot)
    // An empty response after an upload still needs to be applied. Only
    // skip the round trip when neither side has changes to acknowledge.
    return !uploaded && base && remote.data === base ? null : remote
  },
  async apply(bytes: Uint8Array | undefined, remote: Snapshot, original: Baseline | undefined, changes: Change[]) {
    const sent = original && await unpack(original)
    return withDatabase(bytes, ({ db, sql }) => {
      const current = bytes ? snapshot(sql) : undefined
      let merged = remote
      if (current && sent) {
        try { merged = mergeChanges(remote, changesBetween(sent, current), changes) }
        catch { return { conflicts: ["同步期间发生了并发修改，本机版本已保留。"] } }
      }
      if (current) {
        const conflicts = incomingRemovalConflicts(current, merged)
        if (conflicts.length) return { conflicts }
        if (!changesBetween(current, merged).length) {
          return { pending: changesBetween(remote, current).length }
        }
        applySnapshotChanges(sql, current, merged)
      } else {
        replaceSnapshot(sql, merged)
      }
      return { bytes: db.export(), backup: current, pending: changesBetween(remote, snapshot(sql)).length }
    })
  }
}

export type Task = keyof typeof databaseTasks
export type Args<K extends Task> = Parameters<typeof databaseTasks[K]>
export type Result<K extends Task> = Awaited<ReturnType<typeof databaseTasks[K]>>
export interface DatabaseRequest { id: number; task: Task; args: Args<Task> }
export type DatabaseReply = { id: number; result: Result<Task> } |
  { id: number; error: Error; stage?: string }

export function executeTask<K extends Task>(task: K, args: Args<K>) {
  const run = databaseTasks[task] as (...args: Args<K>) => Promise<Result<K>>
  return run(...args)
}
