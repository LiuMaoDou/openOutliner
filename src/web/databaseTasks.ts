import { OutlinerService } from "../backend/services/outliner.js"
import { dispatch } from "../backend/shared/dispatch.js"
import { applySnapshotChanges, changesBetween, mergeChanges, replaceSnapshot, snapshot, validateTrees,
  type Change, type Snapshot } from "../backend/shared/sync.js"
import { decodeEnvelope, type SyncEnvelope } from "../backend/shared/syncProtocol.js"
import { incomingRemovalConflicts } from "../backend/shared/syncSafety.js"
import { draftPatch, type EditorDraft } from "./editorDrafts"
import { checkLocal, openLocal } from "./localDatabase"
import { StorageFailure } from "./storageHealth"

export async function digestSnapshot(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
}

type Local = Awaited<ReturnType<typeof openLocal>>
async function withDatabase<T>(bytes: Uint8Array | undefined, run: (local: Local) => T) {
  const local = await openLocal(bytes)
  try { return run(local) } finally { local.db.close() }
}

// These operations only work on disposable snapshots. IndexedDB, the draft
// journal and all commits remain with the caller under the original Web Lock.
export const databaseTasks = {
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
  async decode(envelope: SyncEnvelope, base: Snapshot | undefined, revision: string | undefined) {
    const remote = await decodeEnvelope(envelope, base, revision, digestSnapshot)
    // Object identity only holds within this thread. Signal a verified empty
    // delta explicitly instead of sending the unchanged baseline back.
    return base && remote.data === base ? null : remote
  },
  apply(bytes: Uint8Array | undefined, remote: Snapshot, sent: Snapshot | undefined, changes: Change[]) {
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
