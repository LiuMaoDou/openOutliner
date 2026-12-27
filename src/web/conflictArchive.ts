import type { SnapshotBackup } from "../backend/shared/syncSafety.js"
import { transaction } from "./storageHealth"

export type ConflictCopy = SnapshotBackup & { conflict: NonNullable<SnapshotBackup["conflict"]> }
const prefix = "conflict-copy:"
function key({ id, side }: Pick<ConflictCopy["conflict"], "id" | "side">) {
  return prefix + id + ":" + side
}

// Append only, in the same transaction as the live state. Separate keys
// keep archived note trees out of normal editing and worker status checks.
export function appendCopies(records: IDBObjectStore, copies: SnapshotBackup[]) {
  for (const copy of copies) {
    if (copy.conflict) records.add(copy, key(copy.conflict))
  }
}

export function readCopies(db: IDBDatabase) {
  return transaction(db, "readonly", records => {
    const request = records.getAll(IDBKeyRange.bound(prefix, prefix + "\uffff"))
    return () => (request.result as ConflictCopy[]).sort((a, b) => a.date.localeCompare(b.date))
  })
}

export function readCopy(db: IDBDatabase, identity: Pick<ConflictCopy["conflict"], "id" | "side">) {
  return transaction(db, "readonly", records => {
    const request = records.get(key(identity))
    return () => request.result as ConflictCopy | undefined
  })
}
