import { describe, expect, it } from "vitest"
import { checkReview, resolveFields, reviewFields, type Review } from "../src/web/conflictReview"
import { backupBeforeSync, type SnapshotBackup } from "../src/backend/shared/syncSafety.js"
import { changesBetween, type Snapshot } from "../src/backend/shared/sync.js"

function fixture(): Review {
  const common = { workspace_id: "w", deleted_at: null, body: "", knowledge: null, updated_at: "yesterday" }
  const base: Snapshot = {
    workspace_folders: [], workspaces: [{ id: "w", root_node_id: "root" }],
    field_definitions: [], tags: [], field_values: [], node_tags: [],
    nodes: [
      { ...common, id: "root", parent_id: null, title: "Root", position: 0 },
      { ...common, id: "a", parent_id: "root", title: "Original", position: 0 },
      { ...common, id: "b", parent_id: "root", title: "Second", position: 1 }
    ]
  }
  const local = structuredClone(base), cloud = structuredClone(base)
  Object.assign(local.nodes[1], { title: "Phone", body: "Phone body", knowledge: "Notes" })
  Object.assign(cloud.nodes[1], { title: "Laptop", body: "Laptop body" })
  cloud.nodes[2].title = "Other edit"
  local.nodes.push({ ...common, id: "c", parent_id: "root", position: 2, title: "New" })
  return { id: "review", base, local, cloud, reasons: ["title", "body"], canMerge: true }
}

describe("offline conflict review", () => {
  it("preserves both sets of unrelated edits and leaves all snapshots immutable", () => {
    const review = fixture()
    const fields = reviewFields(review)
    expect(fields.map(f => f.field)).toEqual(["title", "body"])
    expect(() => resolveFields(review, new Map([[fields[0].key, "cloud"]]))).toThrow("每一处")
    const merged = resolveFields(review, new Map([[fields[0].key, "cloud"], [fields[1].key, "local"]]))
    expect(merged.nodes[1]).toMatchObject({ title: "Laptop", body: "Phone body", knowledge: "Notes" })
    expect(merged.nodes[2].title).toBe("Other edit")
    expect(merged.nodes[3].title).toBe("New")
    expect(changesBetween(review.cloud, merged)).toHaveLength(2)
    expect(review).toEqual(fixture())
  })

  it("retains the distinction between absent knowledge and edited text", () => {
    const review = fixture()
    review.base.nodes[1].knowledge = "Old"
    review.cloud.nodes[1].knowledge = null
    const picks = new Map(reviewFields(review).map(item => [item.key, "cloud" as const]))
    expect(resolveFields(review, picks).nodes[1].knowledge).toBeNull()
  })

  it("refuses field overrides for deletions, structural conflicts and recovery copies", () => {
    const review = fixture()
    review.cloud.nodes[1].deleted_at = "today"
    expect(reviewFields(review)).toEqual([])
    const missing = fixture()
    missing.cloud.nodes.pop()
    expect(reviewFields(missing)).toEqual([])
    const moved = fixture()
    moved.cloud.nodes[2].parent_id = "a"
    moved.local.nodes[1].parent_id = "b"
    expect(reviewFields(moved)).toEqual([])
    expect(reviewFields({ ...fixture(), canMerge: false })).toEqual([])
  })

  it("rejects stale decisions after another tab changes the data or starts a new conflict", () => {
    const review = fixture()
    const { local, base, cloud } = structuredClone(review)
    expect(() => checkReview(review, local, base, cloud, review.id)).not.toThrow()
    expect(() => checkReview(review, local, base, cloud, "next")).toThrow("刷新")
    for (const version of [local, base, cloud]) {
      version.nodes[2].body = "Newer"
      expect(() => checkReview(review, local, base, cloud, review.id)).toThrow("刷新")
      version.nodes[2].body = ""
    }
  })

  it("never rotates either side out with the automatic sync backups", () => {
    const review = fixture()
    let backups: SnapshotBackup[] = (["local", "cloud"] as const).map(side => ({
      data: review[side], date: "then", conflict: { id: "test", side, reasons: ["title"] }
    }))
    for (let i = 0; i < 6; i++) backups = backupBeforeSync(backups, review.base)
    expect(backups.filter(b => b.kind === "sync")).toHaveLength(3)
    expect(backups.filter(b => b.conflict).map(b => b.data)).toEqual([review.local, review.cloud])
  })
})
