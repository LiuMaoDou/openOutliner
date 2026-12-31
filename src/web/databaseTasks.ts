import type { openPages } from "./opfsDatabase"
import { NotFoundError, OutlinerService } from "../backend/services/outliner.js"
import { dispatch } from "../backend/shared/dispatch.js"
import { applySnapshotChanges, changesBetween, countPendingChanges, equal, mergeChanges, replaceSnapshot, snapshot, validateTrees,
  type Change, type Row, type Snapshot } from "../backend/shared/sync.js"
import { decodeEnvelope, type SyncEnvelope } from "../backend/shared/syncProtocol.js"
import { incomingRemovalConflicts } from "../backend/shared/syncSafety.js"
import { draftPatch, type EditorDraft } from "./editorDrafts"
import { checkLocal, openLocal } from "./localDatabase"
import { needsStoredUpgrade, type StoredState } from "../backend/shared/storedState.js"
import { diffBlocks, type Head } from "./databaseBlocks"
import { openStore, readRecords, StorageFailure } from "./storageHealth"

export function digestSnapshot(value: string) {
  return digestBytes(new TextEncoder().encode(value))
}

async function digestBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
}

const imageLimit = 16 * 1024 * 1024

type Local = Awaited<ReturnType<typeof openLocal>>
async function withDatabase<T>(bytes: Uint8Array | undefined, run: (local: Local) => T) {
  releaseReader()
  const local = await openLocal(bytes)
  try { return run(local) } finally { local.db.close() }
}

// A Blob can cross the thread boundary without cloning thousands of rows.
// Keep the exact request snapshot even if another tab writes during the fetch.
type Baseline = Snapshot | Blob
async function unpack(base: Baseline) {
  return base instanceof Blob ? JSON.parse(await base.text()) as Snapshot : base
}

// Speculative exports are reusable only after IndexedDB confirms the exact
// generation under the lock. Never pin a large image or a baseline snapshot.
let image: { name: string; generation: string; data: Uint8Array | WeakRef<Uint8Array> } | undefined
let imageTimer: ReturnType<typeof setTimeout> | undefined
function forgetImage() { image = undefined }
function rememberImage(name: string, head: Head, bytes: Uint8Array) {
  clearTimeout(imageTimer)
  // Large exports can serve an immediate history refresh, but remain
  // collectible as soon as the operation ends, even during a typing burst.
  const data = bytes.length <= imageLimit ? bytes : typeof WeakRef === "function" ? new WeakRef(bytes) : undefined
  image = data && { name, generation: head.generation, data }
  imageTimer = setTimeout(forgetImage, 1500)
}
function cachedImage(name: string, head: Head) {
  if (image?.name !== name || image.generation !== head.generation) return
  return image.data instanceof Uint8Array ? image.data : image.data.deref()
}

// A field PATCH changes only one synchronized row. Retain at most one
// baseline row for the status indicator. Sync still compares full snapshots.
function smallRow(row?: Row) {
  return !row || Object.values(row).every(value => typeof value !== "string" || value.length <= 64 * 1024)
}
let editTimer: ReturnType<typeof setTimeout> | undefined
let edited: { generation: string; id: string; row: Row; summary?: { base?: Row; others: number; pending: number } } | undefined

// Only the worker supplies a factory. Page fallback never opens OPFS.
type Pages = NonNullable<Awaited<ReturnType<typeof openPages>>>
let factory: typeof openPages | undefined
let resident: { name: string; head: Head; connection: Pages } | undefined
let retryAfter = 0
let warming: Promise<unknown> | undefined
export function enablePageWrites(open: typeof openPages) { factory = open }

function releasePages() {
  const old = resident
  resident = undefined
  try { old?.connection.close() } catch { /* Never reuse a failed handle. */ }
}

async function acquirePages(name: string, head: Head, bytes?: Uint8Array) {
  if (resident?.name === name && resident.head.generation === head.generation) return resident
  releasePages()
  if (!bytes || !factory || Date.now() < retryAfter) return
  try {
    const connection = await factory(name, bytes)
    if (connection) {
      releaseReader()
      forgetImage()
      return resident = { name, head, connection }
    }
    factory = undefined
  } catch {
    // Another tab may own the exclusive handle. The current operation
    // continues on the same committed bytes using the SQL.js fallback.
    retryAfter = Date.now() + 15000
  }
}

async function readActiveStore(name: string, mode: "full" | "image" | "status" = "full") {
  // Only inspect an already initialized store, under the caller's data lock.
  // Restricted worker storage, recovery and schema upgrades use the normal
  // checked page path. Never write or retain the IndexedDB connection.
  if (typeof window !== "undefined") return
  try {
    const db = await openStore(name, { existingOnly: true })
    try {
      const edit = edited
      const active = mode === "image" && resident?.name === name ? resident : undefined
      const { state, commits, head } = await readRecords<StoredState & { detached?: boolean }>(db, {
        imageOnly: mode === "image",
        knownGeneration: mode === "status" && edit?.summary ? edit.generation : undefined,
        resident: active?.head,
        cached: h => cachedImage(name, h)
      })
      if (active && (state || !head)) releasePages()
      if (head && !state && !needsStoredUpgrade(head)) {
        if (active) {
          active.head = head
          return { state, commits, head, edit: undefined }
        }
        if (edit?.generation === head.generation && edit.summary) return { state, commits, head, edit }
      }
      if (state?.bytes && !state.conflict && !state.detached && !needsStoredUpgrade(state)) {
        if (head && mode !== "full") rememberImage(name, head, state.bytes)
        return { state, commits, head, edit: edit && edit.generation === head?.generation ? edit : undefined }
      }
    } finally { db.close() }
  } catch { /* Let the page diagnose storage failures or retry on its connection. */ }
}

// A cloud revision alone cannot identify local data. Offline edits can
// change SQLite without changing the revision. Remember only the hashes of
// the last matching pair, never the notes or the database. Every call still
// reads IndexedDB under the data lock, including after a request in flight.
let cleanPair: string | undefined

// Cache one verified correspondence between the serialized Blob and the
// canonical revision. Hash every incoming Blob, even across identical revisions.
// Neither a database nor an unpacked snapshot stays resident for this cache.
let verifiedBase: { revision: string; digest: string } | undefined

async function pairKey(state: Pick<StoredState, "bytes">, serializedBase: string) {
  if (!(state.bytes.buffer instanceof ArrayBuffer) || state.bytes.byteLength > imageLimit ||
      serializedBase.length > 8 * 1024 * 1024) return
  try {
    const bytes = new Uint8Array(state.bytes.buffer, state.bytes.byteOffset, state.bytes.byteLength)
    return await digestBytes(bytes) + ":" + await digestSnapshot(serializedBase)
  } catch { /* Hashing is optional here. Fall back to the SQLite comparison. */ }
}

function queryPaths({ sql }: Pick<Local, "sql">, paths: string[]) {
  const service = new OutlinerService(sql)
  return paths.map(path => {
    try { return { ok: true, value: dispatch(service, "GET", path) } as const }
    catch (error) { return { ok: false, error: error instanceof Error ? error : new Error(String(error)) } as const }
  })
}

// Reuse one short-lived, read-only WASM copy for adjacent batches (workspace
// list, tree, history). Always re-read the committed record under the data
// lock. A cloud revision alone does not identify edits from another tab.
let reader: { name: string; digest: string; local: Local; timer: ReturnType<typeof setTimeout> } | undefined
function releaseReader() {
  if (!reader) return
  clearTimeout(reader.timer)
  reader.local.db.close()
  reader = undefined
}

function keepReader(name: string, digest: string, local: Local) {
  local.sql.exec("PRAGMA foreign_keys = ON; PRAGMA query_only = ON")
  reader = { name, digest, local, timer: setTimeout(releaseReader, 1500) }
}

async function queryStored<T>(name: string, bytes: Uint8Array, query: (local: Local) => T, head?: Head) {
  let digest = bytes.length <= imageLimit ? head?.generation : undefined
  if (!digest && bytes.buffer instanceof ArrayBuffer && bytes.byteLength <= imageLimit) {
    try {
      digest = await digestBytes(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    } catch { /* An unavailable digest only disables reuse. */ }
  }
  if (!digest) return withDatabase(bytes, query)
  if (reader?.name === name && reader.digest === digest) return query(reader.local)
  releaseReader()
  const local = await openLocal(bytes)
  try {
    keepReader(name, digest, local)
    return query(local)
  } catch (error) {
    if (reader) releaseReader()
    else local.db.close()
    throw error
  }
}

// Take exclusive ownership of an exact, committed copy. Remove it from
// the read cache before making any change, even if dispatch later throws.
async function takeWriter(name: string, head: Head, bytes: Uint8Array) {
  if (reader?.name === name && reader.digest === head.generation) {
    clearTimeout(reader.timer)
    const { local } = reader
    reader = undefined
    try {
      local.sql.exec("PRAGMA query_only = OFF")
      return local
    } catch (error) {
      local.db.close()
      throw error
    }
  }
  releaseReader()
  return openLocal(bytes)
}

function applyDraft(sql: Local["sql"], { nodeId, field, expected, value }: EditorDraft) {
  const service = new OutlinerService(sql)
  let current: string | null = null
  try { current = service.getNode(nodeId)[field] ?? "" } catch (error) { if (!(error instanceof NotFoundError)) throw error }
  if (current === null || (current !== expected && current !== value)) return { conflict: current }
  if (current === value) return { changed: false }
  dispatch(service, "PATCH", `/api/nodes/${nodeId}`, draftPatch(field, value))
  cleanPair = undefined
  return { changed: true }
}

type Mutation = { draft: EditorDraft } | { method: string; path: string; body: unknown }

function mutate(sql: Local["sql"], mutation: Mutation): { changed?: boolean; conflict?: string | null; result?: unknown } {
  if ("draft" in mutation) return applyDraft(sql, mutation.draft)
  const result = dispatch(new OutlinerService(sql), mutation.method, mutation.path, mutation.body)
  cleanPair = undefined
  return { changed: true, result }
}

function rememberEdit(sql: Local["sql"], mutation: Mutation, head: Head, generation: string, cleanRow?: Row) {
  if (!("draft" in mutation)) { edited = undefined; return }
  const id = mutation.draft.nodeId
  const row = sql.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as Row
  clearTimeout(editTimer)
  editTimer = setTimeout(() => { edited = undefined }, 5000)
  const previous = cleanRow && smallRow(cleanRow) ? { base: cleanRow, others: 0 }
    : edited?.generation === head.generation && edited.id === id ? edited.summary : undefined
  edited = smallRow(row) ? { generation, id, row, summary: previous &&
    { ...previous, pending: previous.others + Number(!equal(previous.base, row)) } } : undefined
}

// Only the caller can commit a write or acknowledge a draft.
export const databaseTasks = {
  async storedStatus(name: string) {
    const records = await readActiveStore(name, "status")
    if (!records) return
    const { state, commits, edit } = records
    if (edit?.summary) return { commits, pending: edit.summary.pending }
    if (!state) return
    const cached = cleanPair
    if (cached && await pairKey(state, JSON.stringify(state.base)) === cached) {
      return { commits, pending: 0 }
    }
    const pending = await queryStored(name, state.bytes, ({ sql }) => countPendingChanges(sql, state.base), records.head)
    if (edit) {
      const base = state.base.nodes.find(row => row.id === edit.id)
      if (smallRow(base)) edit.summary = { base, pending, others: pending - Number(!equal(base, edit.row)) }
    }
    return { commits, pending }
  },
  async storedSync(name: string) {
    const records = await readActiveStore(name)
    if (!records?.state) return
    const { state, commits } = records
    const serialized = JSON.stringify(state.base)
    const key = await pairKey(state, serialized)
    const { changes, data } = key && key === cleanPair
      ? { changes: [], data: undefined }
      : await databaseTasks.prepare(state.bytes, state.base)
    cleanPair = changes.length ? undefined : key
    const base = new Blob([serialized])
    return { commits, revision: state.revision, restoreKeys: state.restoreKeys, changes, base, data: data ? new Blob([JSON.stringify(data)]) : base }
  },
  read(bytes: Uint8Array, paths: string[]) {
    return withDatabase(bytes, local => queryPaths(local, paths))
  },
  async storedRead(name: string, paths: string[]) {
    const records = await readActiveStore(name, "image")
    if (resident?.name === name && records?.head?.generation === resident.head.generation) {
      const { connection } = resident
      const results = queryPaths(connection, paths)
      if (!connection.pages.failed) return { commits: records.commits, results }
      releasePages()
      return
    }
    if (!records?.state) return
    const { state, commits } = records
    const results = await queryStored(name, state.bytes, local => queryPaths(local, paths), records.head)
    // Prepare from this immutable snapshot without delaying the first render.
    // Later calls must independently revalidate the IDB head before use.
    if (factory && records.head && !resident && !warming && Date.now() >= retryAfter) {
      warming = acquirePages(name, records.head, state.bytes).finally(() => { warming = undefined })
    }
    return { commits, results }
  },
  write(bytes: Uint8Array, method: string, path: string, body: unknown) {
    return withDatabase(bytes, ({ db, sql }) => {
      const result = dispatch(new OutlinerService(sql), method, path, body)
      cleanPair = undefined
      return { bytes: db.export(), result }
    })
  },
  draft(bytes: Uint8Array, draft: EditorDraft) {
    return withDatabase(bytes, ({ db, sql }) => {
      const saved = applyDraft(sql, draft)
      if (saved.changed) return { bytes: db.export() }
      return saved.conflict === undefined ? {} : { conflict: saved.conflict }
    })
  },
  async storedMutation(name: string, mutation: Mutation) {
    if (warming) await warming
    const records = await readActiveStore(name, "image")
    if (!records?.head) return
    const { head, state, commits } = records
    const active = await acquirePages(name, head, state?.bytes)
    if (active) {
      const { sql, pages } = active.connection
      try {
        const cleanRow = "draft" in mutation && head.cleanGeneration === head.generation
          ? sql.prepare("SELECT * FROM nodes WHERE id = ?").get(mutation.draft.nodeId) as Row | undefined
          : undefined
        sql.exec("PRAGMA query_only=OFF")
        const saved = mutate(sql, mutation)
        sql.exec("PRAGMA query_only=ON")
        if (!saved.changed) return { commits, conflict: saved.conflict }
        const update = pages.finish(head)
        rememberEdit(sql, mutation, head, update.head.generation, cleanRow)
        // The next call must see this exact generation in IndexedDB or
        // discard this speculative connection (including after a quota error).
        active.head = update.head
        return { commits, update, result: saved.result, engine: "opfs" }
      } catch (error) {
        releasePages()
        if (!pages.failed) throw error
        retryAfter = Date.now() + 15000
        return // Page retries from the committed IndexedDB image.
      }
    }
    if (!state) return
    const { bytes } = state
    const local = await takeWriter(name, head, bytes)
    try {
      const saved = mutate(local.sql, mutation)
      if (!saved.changed) return { commits, conflict: saved.conflict }
      const result = saved.result
      const next = local.db.export()
      const update = diffBlocks(head, bytes, next)
      rememberImage(name, update.head, next)
      rememberEdit(local.sql, mutation, head, update.head.generation)
      // export() reopens SQLite, so restore both connection pragmas. A
      // failed page commit leaves this generation unreachable.
      if (next.length <= imageLimit) keepReader(name, update.head.generation, local)
      return { commits, update, result }
    } finally {
      if (reader?.local !== local) local.db.close()
    }
  },
  async status(bytes: Uint8Array, base: Snapshot, check: boolean) {
    if (!check) return withDatabase(bytes, ({ sql }) => countPendingChanges(sql, base))
    const pending = await withDatabase(bytes, ({ sql }) => {
      const local = snapshot(sql)
      checkLocal(sql)
      validateTrees(local)
      if (!local.workspaces.length && base.workspaces.length) {
        throw new StorageFailure("检查 SQLite", new Error("本机工作区异常缺失"))
      }
      return changesBetween(base, local).length
    })
    // A verified clean startup need not repeat the full comparison at the
    // first sync. The next read still checks both byte and baseline digests.
    if (!pending && typeof window === "undefined" && bytes.byteLength <= imageLimit) {
      cleanPair = await pairKey({ bytes }, JSON.stringify(base))
    }
    return pending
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
    let digest: string | undefined
    if (!uploaded && input instanceof Blob && input.size <= imageLimit && revision &&
        envelope.version === 2 && envelope.baseRevision === revision && envelope.revision === revision &&
        Array.isArray(envelope.changes) && !envelope.changes.length) {
      digest = await digestBytes(new Uint8Array(await input.arrayBuffer()))
      if (verifiedBase?.revision === revision && verifiedBase.digest === digest) return null
    }
    const base = envelope.version === 2 && input ? await unpack(input) : undefined
    const remote = await decodeEnvelope(envelope, base, revision, digestSnapshot)
    if (digest && revision && remote.data === base) verifiedBase = { revision, digest }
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
        if (conflicts.length) return { conflicts, removal: true }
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
