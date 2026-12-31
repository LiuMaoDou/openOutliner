import { changesBetween, mergeChanges, rowKey, validateTrees, type Row, type Snapshot } from "../backend/shared/sync.js"
import { incomingRemovalConflicts } from "../backend/shared/syncSafety.js"

export type Side = "local" | "cloud"
export interface Review {
  id?: string
  local: Snapshot
  cloud: Snapshot
  base: Snapshot
  reasons: string[]
  detached?: boolean
  canMerge: boolean
}

export const textFields = { title: "标题", body: "备注", knowledge: "知识内容" } as const
export type TextConflict = {
  key: string
  field: keyof typeof textFields
  name: string
  local: Row[string]
  cloud: Row[string]
  base: Row[string]
}

// Limit overrides to fields that really diverged on two live nodes. Leave
// all other changes (including inserts and moves) to the normal merge logic.
function plan(review: Review, picks?: ReadonlyMap<string, Side>) {
  if (!review.canMerge) throw new Error("请核对整套数据。")
  const changes = changesBetween(review.base, review.local)
  const remote = new Map(review.cloud.nodes.map(row => [rowKey("nodes", row), row]))
  const fields: TextConflict[] = []
  for (const change of changes) {
    if (change.table !== "nodes" || !change.before || !change.after) continue
    const other = remote.get(change.key)
    const { before, after } = change
    if (!other || other.deleted_at !== null || before.deleted_at !== null || after.deleted_at !== null) continue
    for (const field of Object.keys(textFields) as (keyof typeof textFields)[]) {
      if (before[field] === after[field] || before[field] === other[field] || after[field] === other[field]) continue
      const key = JSON.stringify([after.id, field])
      fields.push({ key, field, name: String(before.title || other.title || after.id),
        base: before[field], local: after[field], cloud: other[field] })
      const pick = picks ? picks.get(key) : "local"
      if (pick !== "local" && pick !== "cloud") throw new Error("请为每一处冲突选择版本。")
      change.before = { ...change.before, [field]: other[field] }
      change.after = { ...change.after, [field]: pick === "cloud" ? other[field] : after[field] }
    }
  }
  if (!fields.length) throw new Error("没有可单独处理的文字冲突。")
  const merged = mergeChanges(review.cloud, changes)
  validateTrees(merged)
  const removals = incomingRemovalConflicts(review.local, merged)
  if (removals.length) throw new Error(removals[0])
  return { merged, fields }
}

export function reviewFields(review: Review) {
  try { return plan(review).fields } catch { return [] }
}

export function resolveFields(review: Review, picks: ReadonlyMap<string, Side>) {
  return plan(review, picks).merged
}

export function checkReview(review: Review, local: Snapshot, base: Snapshot, cloud: Snapshot, id?: string) {
  if (id !== review.id || changesBetween(review.local, local).length ||
      changesBetween(review.base, base).length || changesBetween(review.cloud, cloud).length) {
    throw new Error("数据已变化，请刷新冲突记录后重新核对。")
  }
}
