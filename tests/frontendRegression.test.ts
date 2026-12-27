import { describe, expect, it } from "vitest";
import { mobileRange, planMobileWindow } from "../src/web/VirtualOutlineList";
import { createOutlineSearch, computeVisibleIds, fromNestedTree, getFlatNodeDepth, getNode, hasNode, getSiblingIndex, isDescendant, moveNode, removeNodes, searchNodeIds, selectedNodeText, updateNode } from "../src/web/flatTree.js";
import type { OutlineTreeNode } from "../src/web/api.js";
import { getDueReminderCutoff, getDueReminderNodes } from "../src/web/dueTasks.js";

const node = (id: string, title: string, children: OutlineTreeNode[] = [], patch: Partial<OutlineTreeNode> = {}): OutlineTreeNode => ({
  id, title, children, workspaceId: "system:today", parentId: null, position: 0,
  body: "", knowledge: null, dueDate: null, done: false, collapsed: false, createdAt: "", updatedAt: "", tags: [], fieldValues: [], ...patch
});

describe("single-row snapshots", () => {
  it("edits without enumerating the index and preserves dated rows and older snapshots", () => {
    const cutoff = "2026-12-27";
    const { state } = fromNestedTree(node("root", "", [
      node("Aa", "Before", [], { dueDate: cutoff }), node("BB", "Other"), node("untouched", "Still here")
    ]));
    let scans = 0;
    state.nodes = new Proxy(state.nodes, {
      ownKeys(target) { scans++; return Reflect.ownKeys(target); }
    });
    // Aa and BB collide in the same bucket. Neither edit may clobber the other.
    const first = updateNode(state, "Aa", { title: "After" });
    const second = updateNode(first, "BB", { body: "Comment", dueDate: cutoff });
    const third = updateNode(second, "Aa", { dueDate: null });
    expect(getNode(first, "BB")?.body).toBe("");
    expect(getNode(second, "BB")?.body).toBe("Comment");
    expect(getNode(second, "Aa")?.title).toBe("After");
    expect(getNode(third, "untouched")).toBe(getNode(state, "untouched"));
    expect(getNode(third, "Aa")?.childIds).toBe(getNode(state, "Aa")?.childIds);
    expect(getDueReminderNodes(state, cutoff).map(row => row.title)).toEqual(["Before"]);
    expect(getDueReminderNodes(second, cutoff).map(row => row.title)).toEqual(["After", "Other"]);
    expect(getDueReminderNodes(third, cutoff).map(row => row.title)).toEqual(["Other"]);
    expect(getDueReminderNodes(updateNode(third, "BB", { done: true }), cutoff)).toEqual([]);
    expect(searchNodeIds(third, "comment")).toEqual(["BB"]);
    expect(updateNode(third, "BB", { body: "Comment" })).toBe(third);
    expect(updateNode(third, "missing", { body: "Never" })).toBe(third);
    expect(scans).toBe(0);
    const moved = moveNode(third, "BB", "Aa", 0);
    expect(scans).toBe(1);
    expect(getNode(moved, "BB")).toMatchObject({ body: "Comment", parentId: "Aa" });
    expect(getNode(third, "BB")?.parentId).toBe("root");
    expect(hasNode(removeNodes(moved, ["Aa"]), "BB")).toBe(false);
    expect(structuredClone(third).nodes.BB.body).toBe("Comment");
    expect(JSON.parse(JSON.stringify(second)).nodes.Aa.title).toBe("After");
    expect(Object.keys(third.nodes)).toEqual(["root", "Aa", "BB", "untouched"]);
  });

  it("bounds lookup depth across long typing sessions and independent edits", () => {
    const { state } = fromNestedTree(node("root", "", Array.from({ length: 1000 }, (_, i) => node(String(i), ""))));
    let latest = state;
    for (let i = 0; i < 10000; i++) latest = updateNode(latest, String(i % 1000), { title: String(i) });
    for (let i = 0; i < 1000; i++) {
      expect(getNode(latest, String(i))?.title).toBe(String(9000 + i));
      expect(getNode(state, String(i))?.title).toBe("");
    }
    expect(getNode(latest, "root")).toBe(getNode(state, "root"));
    expect(Object.values(latest.nodes)).toHaveLength(1001);
  });
});

describe("due reminders", () => {
  it("includes overdue, today and tomorrow tasks, excluding completed, undated and later tasks", () => {
    const { state } = fromNestedTree(node("root", "Workspace", [
      node("tomorrow", "Tomorrow", [], { dueDate: "2026-09-22" }),
      node("later", "Later", [], { dueDate: "2026-09-23" }),
      node("today", "Today", [], { dueDate: "2026-09-21" }),
      node("overdue", "Overdue", [], { dueDate: "2026-09-20" }),
      node("done", "Done", [], { dueDate: "2026-09-20", done: true }),
      node("undated", "Undated")
    ], { dueDate: "2026-09-20" }));
    const cutoff = getDueReminderCutoff(new Date(2026, 8, 21, 0, 1));
    expect(getDueReminderNodes(state, cutoff).map(item => item.id)).toEqual(["overdue", "today", "tomorrow"]);
    expect(getDueReminderNodes(null, cutoff)).toEqual([]);
  });

  it("merges other pages with live edits without duplicates or stale current-page tasks", () => {
    const cutoff = "2026-09-22";
    const previous = [
      node("edited", "Old title", [], { dueDate: "2026-09-20" }),
      node("removed", "Removed", [], { dueDate: "2026-09-20" }),
      node("completed", "Completed", [], { dueDate: "2026-09-20" }),
      node("rescheduled", "Rescheduled", [], { dueDate: "2026-09-20" }),
      node("other", "Other page", [], { workspaceId: "system:week", dueDate: "2026-09-19" })
    ];
    const { state } = fromNestedTree(node("root", "Page", [
      node("edited", "New title", [], { dueDate: "2026-09-21" }),
      node("completed", "Completed", [], { dueDate: "2026-09-20", done: true }),
      node("rescheduled", "Rescheduled", [], { dueDate: "2026-09-23" })
    ]));
    expect(getDueReminderNodes(state, cutoff, previous).map(item => [item.id, item.title]))
      .toEqual([["other", "Other page"], ["edited", "New title"]]);
    expect(getDueReminderNodes(null, cutoff, previous)).toHaveLength(5);
    const custom = node("custom", "Custom workspace", [], { workspaceId: "custom", dueDate: cutoff });
    const customState = fromNestedTree(node("custom-root", "Today", [custom], { workspaceId: "custom" })).state;
    expect(getDueReminderNodes(customState, cutoff, [custom])).toEqual([]);
    const moved = node("edited", "New title", [], { workspaceId: "destination", dueDate: "2026-09-21" });
    expect(getDueReminderNodes(state, cutoff, [moved]).map(item => item.id)).toEqual(["edited"]);
  });

  it.each([
    [new Date(2026, 8, 30, 23, 59), "2026-10-01"],
    [new Date(2026, 11, 31, 0, 1), "2027-01-01"],
    [new Date(2028, 1, 28, 12), "2028-02-29"],
    [new Date(2026, 2, 8, 0, 1), "2026-03-09"]
  ])("uses the next local calendar day for %s", (now, expected) => {
    expect(getDueReminderCutoff(now)).toBe(expected);
  });
});

describe("outline search", () => {
  it("narrows Chinese and Latin matches without losing hidden rows or stale edits", () => {
    const search = createOutlineSearch();
    const { state } = fromNestedTree(node("r", "Title", [
      node("a", "概率", [node("hidden", "Other", [], { knowledge: "概率论 A" })], { collapsed: true }),
      node("b", "概率论 B"), node("c", "Other")
    ]));
    expect(search(state, "概率")).toEqual(["a", "hidden", "b"]);
    expect(search(state, " 概率论 a ")).toEqual(["hidden"]);
    expect(search(state, "概率论")).toEqual(["hidden", "b"]);
    expect(search(state, "概率论 Z")).toEqual([]);
    expect(updateNode(state, "b", { title: "概率论 B" })).toBe(state);
    const edited = updateNode(state, "b", { title: "概率论 Zero" });
    expect(search(edited, "概率论 ze")).toEqual(["b"]);
    expect(search(edited, "")).toEqual(["a", "b", "c"]);
    expect(search(edited, "other")).toEqual(["hidden", "c"]);
    const other = fromNestedTree(node("r2", "Workspace", [node("x", "Others")])).state;
    expect(search(other, "others")).toEqual(["x"]);
  });

  it("keeps cached search results current when a note changes or is removed", () => {
    const { state } = fromNestedTree(node("root", "Workspace", [
      node("a", "First", [], { knowledge: "Original answer" }), node("b", "Second")
    ]));
    const cache = new WeakMap();
    expect(searchNodeIds(state, "original", cache)).toEqual(["a"]);
    expect(searchNodeIds(state, "ORIGINAL ANSWER", cache)).toEqual(["a"]);
    const edited = updateNode(state, "a", { knowledge: "Second answer" });
    expect(searchNodeIds(edited, "original", cache)).toEqual([]);
    expect(searchNodeIds(edited, "second", cache)).toEqual(["a", "b"]);
    expect(searchNodeIds(removeNodes(edited, ["a"]), "second", cache)).toEqual(["b"]);
  });

  it("finds nested titles and notes inside collapsed branches without expanding them", () => {
    const { state } = fromNestedTree(node("root", "Workspace", [
      node("parent", "Parent", [
        node("child", "Hidden TARGET"),
        node("nested", "Nested", [node("deep", "Deep", [], { body: "target in notes" })], { collapsed: true })
      ], { collapsed: true }),
      node("sibling", "Another target")
    ]));
    expect(computeVisibleIds(state)).toEqual(["parent", "sibling"]);
    expect(searchNodeIds(state, " TARGET ")).toEqual(["child", "deep", "sibling"]);
    expect(state.nodes.parent.collapsed).toBe(true);
    expect(searchNodeIds(state, "")).toEqual(["parent", "sibling"]);
    expect(searchNodeIds(state, "Workspace")).toEqual([]);
  });
});

describe("large outline operations", () => {
  it("uses the ordered sibling index for mutations on outlines with legacy positions", () => {
    const { state } = fromNestedTree(node("root", "Root", [
      node("first", "First", [], { position: 5.5 }),
      node("parent", "Parent", [node("child", "Child", [], { position: 2.5 })], { position: 10 }),
      node("last", "Last", [], { position: 24.5 })
    ]));
    expect(getSiblingIndex(state, "first")).toBe(0);
    expect(getSiblingIndex(state, "parent")).toBe(1);
    expect(getSiblingIndex(state, "child")).toBe(0);
    expect(getSiblingIndex(state, "last")).toBe(2);
    expect(getSiblingIndex(state, "root")).toBeUndefined();
    expect(getSiblingIndex(state, "missing")).toBeUndefined();

    const outdented = moveNode(state, "child", "root", getSiblingIndex(state, "parent")! + 1);
    expect(outdented.nodes.root.childIds).toEqual(["first", "parent", "child", "last"]);
    expect(getSiblingIndex(outdented, "child")).toBe(2);
  });

  it("copies selected visible titles in outline order without including collapsed children", () => {
    const { state } = fromNestedTree(node("root", "Root", [
      node("first", "First", [node("hidden", "Hidden")], { collapsed: true }),
      node("second", "Second\ncontinued"),
      node("third", "Third")
    ]));
    expect(selectedNodeText(state, ["third", "hidden", "first", "second", "missing"]))
      .toBe("First\nSecond\ncontinued\nThird");
  });
  it("deletes overlapping selections across parents without mutating the original tree", () => {
    const { state } = fromNestedTree(node("root", "Root", [
      node("keep", "Keep"),
      node("parent", "Parent", [node("child", "Child")], { position: 1 }),
      node("other", "Other", [node("remove", "Remove"), node("stay", "Stay", [], { position: 1 })], { position: 2 })
    ]));
    const next = removeNodes(state, ["parent", "child", "parent", "remove", "missing", "root"]);
    expect(computeVisibleIds(next)).toEqual(["keep", "other", "stay"]);
    expect(next.nodes.other.position).toBe(1);
    expect(next.nodes.stay.position).toBe(0);
    expect(next.nodes.keep).toBe(state.nodes.keep);
    expect(next.nodes.child).toBeUndefined();
    expect(computeVisibleIds(state)).toEqual(["keep", "parent", "child", "other", "remove", "stay"]);
    expect(removeNodes(state, ["root", "missing"])).toBe(state);
  });

  it("converts, searches and deletes a 12000-level tree without overflowing the call stack", () => {
    const root = node("root", "Root");
    let parent = root;
    for (let index = 0; index < 12000; index += 1) {
      const child = node(`deep-${index}`, index === 11999 ? "Target" : "Node");
      parent.children.push(child);
      parent = child;
    }
    const { state, visibleIds } = fromNestedTree(root);
    expect(visibleIds).toHaveLength(12000);
    expect(getFlatNodeDepth(state, "deep-11999", 6)).toBe(6);
    expect(getFlatNodeDepth(state, "deep-3", 6)).toBe(3);
    expect(getFlatNodeDepth(state, "deep-11999")).toBe(11999);
    expect(computeVisibleIds(state)).toEqual(visibleIds);
    expect(searchNodeIds(state, "target")).toEqual(["deep-11999"]);
    expect(isDescendant(state, "deep-0", "deep-11999")).toBe(true);
    expect(isDescendant(state, "deep-11999", "deep-0")).toBe(false);
    expect(isDescendant(state, "missing", "deep-0")).toBe(false);
    const next = removeNodes(state, ["deep-0"]);
    expect(Object.keys(next.nodes)).toEqual(["root"]);
    expect(next.nodes.root.childIds).toEqual([]);
    expect(state.nodes.root.childIds).toEqual(["deep-0"]);
  });
});

describe("mobile virtual window", () => {
  const plan = (first: number, last: number, count: number, previous?: { first: number; last: number }) => {
    const indexes = mobileRange({ startIndex: first, endIndex: last, count, overscan: 20 })
    return planMobileWindow({ first: indexes[0], last: indexes.at(-1)! }, { first, last }, previous)
  }

  it("covers jumps immediately and refills optional rows in bounded steps", () => {
    let window = plan(500, 513, 1000, { first: 0, last: 40 })
    expect(window).toEqual({ first: 496, last: 519, pending: true })
    for (let i = 0; i < 3; i++) {
      const next = plan(500, 513, 1000, window)
      expect(window.first - next.first).toBe(4)
      expect(next.last - window.last).toBe(4)
      window = next
    }
    expect(window).toEqual({ first: 484, last: 531, pending: false })
    const forward = plan(504, 517, 1000, window)
    expect(plan(500, 513, 1000, forward)).toEqual(forward)
  })

  it("never schedules a stale index after a reversal, resize or deletion", () => {
    let window = plan(400, 412, 500)
    for (const [first, last, count] of [[410, 422, 500], [381, 396, 500], [2, 13, 14], [0, 0, 1]]) {
      window = plan(first, last, count, window)
      expect(window.first).toBeGreaterThanOrEqual(0)
      expect(window.first).toBeLessThanOrEqual(first)
      expect(window.last).toBeGreaterThanOrEqual(last)
      expect(window.last).toBeLessThan(count)
    }
    expect(window.pending).toBe(false)
  })

  it("buffers rows in blocks without cutting off the first or last visible item", () => {
    const range = (startIndex: number, endIndex: number, count = 100) =>
      mobileRange({ startIndex, endIndex, count, overscan: 12 });
    expect(range(0, 2, 3)).toEqual([0, 1, 2]);
    expect(range(20, 34)).toEqual(range(21, 35));
    expect(range(20, 34)).toEqual(Array.from({ length: 40 }, (_, i) => i + 8));
    expect(range(85, 99).at(-1)).toBe(99);
    expect(range(2, 5, 7)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});
