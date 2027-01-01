import { changesBetween, equal, mergeChanges, rowKey, tables, validateTrees, type Change, type Row, type Snapshot, type Table } from "../backend/shared/sync.js"
import { archivedContent, removedSystemWorkspaceNames } from "../backend/shared/syncSafety.js"
import type { Review } from "./conflictReview"

type ObjectTable = "workspaces" | "nodes"
type Receipt = {
  object_type: ObjectTable
  object_id: string
  created_at: string
  removed_at: string
  source: "server" | "sync" | "archive"
  device_id: string
  archive_digest?: string
  archive_versions?: string[]
}
export type DeletionLog = { revision: string; removals: Receipt[] }
const key = (table: Table, id: Row["id"]) => JSON.stringify([table, id])
const index = (rows: Row[]) => new Map(rows.map(row => [row.id, row]))

export { archivedContent }

// Older builds timestamped an unchanged workspace and root on blur.
function sameContent(before: Row, after: Row) {
  return equal(before, { ...after, updated_at: before.updated_at })
}

// Inserting above a sibling also advances its position. Only discount the
// exact displacement from new siblings, never a move or content change.
function insertionShifts(local: Row[], original: Map<Row["id"], Row>) {
  const added = new Map<Row["id"], number>()
  const shifted = new Set<Row["id"]>()
  for (const row of [...local].sort((a, b) => Number(a.position) - Number(b.position))) {
    if (row.deleted_at !== null) continue
    const before = original.get(row.id), offset = added.get(row.parent_id) ?? 0
    if (!before) {
      added.set(row.parent_id, offset + 1)
    } else if (offset && Number(before.position) + offset === row.position &&
               sameContent(before, { ...row, position: before.position })) {
      shifted.add(row.id)
    }
  }
  return shifted
}

// A phone may have appended to an old, shorter list. Keep the new tail
// together after the current cloud tail without renumbering desktop rows.
function rebaseAppends(pending: Change[], local: Snapshot, cloud: Snapshot) {
  const cloudIds = new Set(cloud.nodes.map(row => row.id))
  const appends = pending.filter(c => c.table === "nodes" && !c.before &&
    c.after?.deleted_at === null && c.after.parent_id !== null && !cloudIds.has(c.after.id))
  if (!appends.length) return
  const added = new Set(appends.map(c => c.after!.id))
  const tail = (rows: Row[]) => {
    const last = new Map<Row["id"], number>()
    for (const row of rows) {
      if (row.deleted_at !== null || added.has(row.id)) continue
      last.set(row.parent_id, Math.max(last.get(row.parent_id) ?? -1, Number(row.position)))
    }
    return last
  }
  const here = tail(local.nodes), there = tail(cloud.nodes)
  for (const change of appends) {
    const row = change.after!, position = Number(row.position)
    const from = here.get(row.parent_id) ?? -1, to = there.get(row.parent_id) ?? -1
    if (position > from && to !== from) change.after = { ...row, position: position + to - from }
  }
}

export async function verifiedMerge(base: Snapshot, local: Snapshot, cloud: Snapshot, log: DeletionLog,
  digest: (value: string) => Promise<string>) {
  if (removedSystemWorkspaceNames(base, cloud).length) return
  const receipts = new Map(log.removals.map(item => [key(item.object_type, item.object_id), item]))
  const verified: Receipt[] = []
  const shiftedRemovals = new Set<Row["id"]>()
  const removedNodes = new Set<Row["id"]>()
  for (const table of ["workspaces", "nodes"] as const) {
    const original = index(base[table]), remote = index(cloud[table])
    let shifted: Set<Row["id"]> | undefined
    for (const row of local[table]) {
      if (remote.has(row.id) || (table === "nodes" && row.deleted_at !== null)) continue
      const item = receipts.get(key(table, row.id))
      const before = original.get(row.id)
      // Only the last acknowledged snapshot distinguishes an offline insert
      // from a remote removal. Never replay a previously deleted ID as new.
      if (!before) {
        if (item) return
        continue
      }
      if (!item || item.created_at !== row.created_at) return
      if (!sameContent(before, row)) {
        if (table !== "nodes") return
        shifted ??= insertionShifts(local.nodes, original)
        if (!shifted.has(row.id)) return
        shiftedRemovals.add(row.id)
      }
      if (item.source === "archive") {
        // An older replica may predate a title change or a trip through
        // the recycle bin. Only trust versions observed in server backups.
        const hash = await digest(archivedContent(row))
        if (!item.archive_digest || (hash !== item.archive_digest &&
            !(Array.isArray(item.archive_versions) && item.archive_versions.includes(hash)))) return
      } else if (item.source !== "server" && item.source !== "sync") return
      if (table === "nodes") removedNodes.add(row.id)
      verified.push(item)
    }
  }
  // Preserve unrelated edits made while paused. A change to a removed
  // parent or an unacknowledged local deletion needs a separate review.
  try {
    const pending = changesBetween(base, local).filter(({ table, before, after }) => {
      if (!before || !after || (table !== "nodes" && table !== "workspaces")) return true
      return !sameContent(before, after) && !(table === "nodes" && shiftedRemovals.has(after.id))
    })
    // A receipt verifies the node identity only. A local field/tag edit to
    // that identity is not safe to drop, even when its link is now absent.
    if (pending.some(c => (c.table === "node_tags" || c.table === "field_values") &&
        removedNodes.has((c.after ?? c.before)!.node_id))) return
    if (pending.length) rebaseAppends(pending, local, cloud)
    const merged = pending.length ? mergeChanges(cloud, pending) : cloud
    const next = changesBetween(cloud, merged)
    if (next.some(change => !change.after || (change.table === "nodes" && change.after.deleted_at !== null))) return
    // validateTrees checks cycles and workspace boundaries. SQLite normally
    // checks missing parents, but an orphan must remain reviewable before save.
    if (next.length) {
      const nodes = index(merged.nodes), spaces = index(merged.workspaces), folders = index(merged.workspace_folders)
      for (const { table, after } of next) {
        if (!after) return
        if (table === "nodes" && (!spaces.has(after.workspace_id) ||
            (after.parent_id !== null && !nodes.has(after.parent_id)))) return
        if (table === "workspaces" && ((after.parent_workspace_id !== null && !spaces.has(after.parent_workspace_id)) ||
            (after.folder_id !== null && !folders.has(after.folder_id)))) return
      }
    }
    validateTrees(merged)
    return { merged, pending: next.length, verified }
  } catch { return }
}

export type RecoveryItem = { key: string; label: string }
export function recoveryItems(source: Snapshot, target: Snapshot, includeTrashed = false) {
  const items: RecoveryItem[] = []
  const workspaces = index(target.workspaces), nodes = index(target.nodes)
  const names = new Map(source.workspaces.map(row => [row.id, row.name]))
  for (const row of source.workspaces) {
    if (!workspaces.has(row.id)) items.push({ key: key("workspaces", row.id), label: `工作区 · ${row.name}（含缺失的子项）` })
  }
  for (const row of source.nodes) {
    if (row.parent_id === null || row.deleted_at !== null) continue
    if (nodes.has(row.id) && (!includeTrashed || nodes.get(row.id)?.deleted_at === null)) continue
    items.push({ key: key("nodes", row.id), label: `${names.get(row.workspace_id)} · ${row.title || "（空节点）"}` })
  }
  return items
}

// Add just the requested rows, the chain to their roots and related metadata.
// Existing live IDs (including content moved to another workspace) always win.
export function restoreSelected(source: Snapshot, target: Snapshot, picks: ReadonlySet<string>, allowTrashed = false) {
  const result = structuredClone(target)
  const existing = new Map(tables.map(table => [table, new Map(result[table].map(row => [rowKey(table, row), row]))]))
  const from = new Map(tables.map(table => [table, index(source[table])]))
  const restored = new Set<Row["id"]>(), whole = new Set<Row["id"]>()
  function insert(table: Table, row: Row) {
    const rows = existing.get(table)!, id = rowKey(table, row), old = rows.get(id)
    if (old) {
      if (table !== "nodes" || old.deleted_at === null || row.deleted_at !== null) return
      if (!allowTrashed || old.created_at !== row.created_at) throw new Error("节点已在回收站，请先核对回收站中的版本。")
      Object.assign(old, row)
    } else {
      rows.set(id, row)
      result[table].push(row)
    }
    if (table === "nodes") restored.add(row.id)
    if (table === "workspaces") {
      include("workspace_folders", row.folder_id)
      include("workspaces", row.parent_workspace_id)
      include("nodes", row.root_node_id)
    }
    if (table === "nodes") {
      include("workspaces", row.workspace_id)
      include("nodes", row.parent_id)
    }
    if (table === "node_tags" || table === "field_definitions") include("tags", row.tag_id)
    if (table === "field_values") include("field_definitions", row.field_id)
  }
  function include(table: Table, id: Row["id"]) {
    if (id === null) return
    const row = from.get(table)!.get(id)
    if (!row) throw new Error("缺少恢复所需的关联记录。")
    insert(table, row)
  }
  const children = new Map<Row["id"], Row[]>()
  for (const row of source.workspaces) {
    const siblings = children.get(row.parent_workspace_id) ?? []
    siblings.push(row)
    children.set(row.parent_workspace_id, siblings)
  }
  function subtree(row: Row) {
    if (whole.has(row.id)) return
    whole.add(row.id)
    insert("workspaces", row)
    for (const child of children.get(row.id) ?? []) subtree(child)
  }
  for (const row of source.workspaces) if (picks.has(key("workspaces", row.id))) subtree(row)
  for (const row of source.nodes) {
    if (whole.has(row.workspace_id) || picks.has(key("nodes", row.id))) insert("nodes", row)
  }
  for (const table of ["tags", "field_definitions"] as const) {
    for (const row of source[table]) if (whole.has(row.workspace_id)) insert(table, row)
  }
  for (const table of ["node_tags", "field_values"] as const) {
    // A trashed copy can hold older values or links explicitly removed offline.
    result[table] = result[table].filter(row => {
      if (!restored.has(row.node_id)) return true
      existing.get(table)!.delete(rowKey(table, row))
      return false
    })
    for (const row of source[table]) if (restored.has(row.node_id)) insert(table, row)
  }
  validateTrees(result)
  return result
}

// Diff from the side with surviving edits onto the side with deletions.
// Unrelated additions and edits still pass through the normal three-way merge.
export function deletionPlan(review: Review) {
  if (review.detached) return
  for (const side of ["local", "cloud"] as const) {
    const source = review[side], target = side === "local" ? review.cloud : review.local
    if (removedSystemWorkspaceNames(source, target).length || removedSystemWorkspaceNames(target, source).length) continue
    const missing = new Set<Row["id"]>(), workspaces = new Set<Row["id"]>()
    const baseNodes = index(review.base.nodes), baseWorkspaces = index(review.base.workspaces)
    const nodes = index(target.nodes), spaces = index(target.workspaces)
    for (const row of source.workspaces) {
      if (baseWorkspaces.has(row.id) && !spaces.has(row.id)) workspaces.add(row.id)
    }
    for (const row of source.nodes) {
      const old = baseNodes.get(row.id)
      if (old && (!nodes.has(row.id) || (old.deleted_at === null && nodes.get(row.id)?.deleted_at !== null && row.deleted_at === null))) missing.add(row.id)
    }
    if (!missing.size && !workspaces.size) continue
    // A new child created offline beneath a deleted parent has no baseline
    // row of its own. Offer it for recovery along with that parent.
    for (const [rows, parent, ids, existing] of [
      [source.workspaces, "parent_workspace_id", workspaces, spaces],
      [source.nodes, "parent_id", missing, nodes]
    ] as const) {
      const children = new Map<Row["id"], Row["id"][]>()
      for (const row of rows) {
        if (existing.has(row.id)) continue
        if (workspaces.has(row.workspace_id)) ids.add(row.id)
        const siblings = children.get(row[parent]) ?? []
        siblings.push(row.id)
        children.set(row[parent], siblings)
      }
      for (const id of ids) {
        for (const child of children.get(id) ?? []) ids.add(child)
      }
    }
    const changes = changesBetween(review.base, source).filter(change => {
      const row = (change.after ?? change.before)!
      if (change.table === "workspaces") return !workspaces.has(row.id)
      if (change.table === "nodes") return !missing.has(row.id)
      return !workspaces.has(row.workspace_id) && !missing.has(row.node_id)
    })
    try {
      const merged = mergeChanges(target, changes)
      validateTrees(merged)
      const items = recoveryItems(source, merged, true)
      if (items.length) return { side, source, merged, items }
    } catch { /* Another conflict still needs review. */ }
  }
}
