/**
 * Flat tree data structure with O(1) node lookup.
 *
 * Instead of a deeply nested OutlineTreeNode tree, we maintain:
 * - getNode(state, id) for point reads, state.nodes for bulk operations
 * - rootId: string                   — the root node id
 * Visible IDs are computed separately for virtual scrolling.
 */

import type { OutlineTreeNode, Tag, FieldValue } from "./api";

export interface FlatNodeData {
  id: string;
  workspaceId: string;
  parentId: string | null;
  position: number;
  title: string;
  body: string;
  knowledge: string | null;
  dueDate: string | null;
  done: boolean;
  collapsed: boolean;
  createdAt: string;
  updatedAt: string;
  tags: Tag[];
  fieldValues: FieldValue[];
  childIds: string[];
}

export interface FlatTreeState {
  nodes: Record<string, FlatNodeData>;
  rootId: string;
}

// Field edits share the last structural snapshot. Copy one sparse bucket
// and the directory, never a chain of earlier versions. Full enumeration,
// serialization and structural operations still see an ordinary record.
interface Edits {
  base: FlatTreeState["nodes"];
  buckets: Map<string, FlatNodeData>[];
}
const edits = new WeakMap<FlatTreeState, Edits>();

function bucketIndex(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) & 255;
  return hash;
}

function materialize({ base, buckets }: Edits): FlatTreeState["nodes"] {
  const nodes = { ...base };
  for (const bucket of buckets) {
    if (bucket) for (const [id, node] of bucket) nodes[id] = node;
  }
  return nodes;
}

// Only dated rows can affect reminders. Structural changes invalidate the
// index, while edits that preserve membership can reuse it across snapshots.
const datedIds = new WeakMap<FlatTreeState, readonly string[]>();

export function getDatedNodeIds(state: FlatTreeState): readonly string[] {
  const cached = datedIds.get(state);
  if (cached) return cached;
  const ids: string[] = [];
  const base = edits.get(state)?.base ?? state.nodes;
  for (const id in base) {
    if (id !== state.rootId && getNode(state, id)?.dueDate != null) ids.push(id);
  }
  datedIds.set(state, ids);
  return ids;
}

// ─── Conversion ───────────────────────────────────────────────────

/** Convert a nested OutlineTreeNode (from API) into FlatTreeState + visible IDs */
export function fromNestedTree(root: OutlineTreeNode): {
  state: FlatTreeState;
  visibleIds: string[];
} {
  const nodes: Record<string, FlatNodeData> = Object.create(null);
  const dated: string[] = [];
  const visibleIds: string[] = [];

  const stack = [{ node: root, parentId: null as string | null, visible: true }];
  while (stack.length) {
    const { node, parentId, visible } = stack.pop()!;
    const { children, ...rest } = node;
    const childIds = children.map(c => c.id);
    nodes[node.id] = { ...rest, parentId, childIds };
    if (parentId !== null && node.dueDate != null) dated.push(node.id);
    if (parentId !== null && visible) visibleIds.push(node.id);
    // The synthetic workspace root is never displayed or expandable.
    const childVisible = visible && (parentId === null || !node.collapsed);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({ node: children[index], parentId: node.id, visible: childVisible });
    }
  }

  const state = { nodes, rootId: root.id };
  datedIds.set(state, dated);
  return { state, visibleIds };
}

// ─── Visible ID Computation ───────────────────────────────────────

/** Compute visible IDs from flat state. Only called on structural changes. */
export function computeVisibleIds(state: FlatTreeState): string[] {
  const ids: string[] = [];
  const root = getNode(state, state.rootId);
  if (!root) return ids;

  const stack = [...root.childIds].reverse();
  while (stack.length) {
    const id = stack.pop()!;
    ids.push(id);
    const node = getNode(state, id);
    if (node && !node.collapsed) {
      for (let index = node.childIds.length - 1; index >= 0; index -= 1) stack.push(node.childIds[index]);
    }
  }
  return ids;
}

/** Copy only selected, visible rows in their outline order. */
export function selectedNodeText(state: FlatTreeState, selectedIds: Iterable<string>): string {
  const selected = new Set(selectedIds);
  return computeVisibleIds(state)
    .filter(id => selected.has(id) && hasNode(state, id))
    .map(id => getNode(state, id)!.title)
    .join("\n");
}

function matches(node: FlatNodeData, query: string, cache?: WeakMap<FlatNodeData, string>) {
  let text = cache?.get(node);
  if (text === undefined) {
    text = `${node.title}\n${node.body}\n${node.knowledge ?? ""}`.toLowerCase();
    cache?.set(node, text);
  }
  return text.includes(query);
}

/** Limit a more specific query to prior hits only on the exact same immutable tree.
 * Backspacing, changing workspaces or editing the tree starts a new traversal. */
export function createOutlineSearch() {
  const cache = new WeakMap<FlatNodeData, string>();
  let previous: { state: FlatTreeState; query: string; ids: string[] } | undefined;
  return (state: FlatTreeState, query: string): string[] => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      previous = undefined;
      return computeVisibleIds(state);
    }
    if (previous?.state === state && previous.query === normalized) return previous.ids;
    const ids = previous?.state === state && normalized.startsWith(previous.query)
      ? previous.ids.filter(id => matches(getNode(state, id)!, normalized, cache))
      : searchNodeIds(state, query, cache);
    previous = { state, query: normalized, ids };
    return ids;
  };
}

/** Search the entire outline in document order, including collapsed branches. */
export function searchNodeIds(state: FlatTreeState, query: string, cache?: WeakMap<FlatNodeData, string>): string[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return computeVisibleIds(state);
  const ids: string[] = [];
  const stack = [state.rootId];
  while (stack.length) {
    const id = stack.pop()!;
    const node = getNode(state, id);
    if (!node) continue;
    if (id !== state.rootId && matches(node, normalized, cache)) ids.push(id);
    for (let index = node.childIds.length - 1; index >= 0; index -= 1) stack.push(node.childIds[index]);
  }
  return ids;
}

// ─── Immutable mutations ────────

function cloneState(state: FlatTreeState): FlatTreeState {
  const index = edits.get(state);
  return { nodes: index ? materialize(index) : { ...state.nodes }, rootId: state.rootId };
}

function cloneNode(state: FlatTreeState, id: string): void {
  const n = state.nodes[id];
  state.nodes[id] = { ...n, childIds: [...n.childIds] };
}

function normalizePositions(state: FlatTreeState, parentId: string): void {
  const parent = state.nodes[parentId];
  if (!parent) return;
  parent.childIds.forEach((cid, i) => {
    if (state.nodes[cid].position !== i) state.nodes[cid] = { ...state.nodes[cid], position: i };
  });
}

export function updateNode(
  state: FlatTreeState,
  id: string,
  patch: Partial<FlatNodeData>
): FlatTreeState {
  const node = getNode(state, id);
  if (!node || (Object.keys(patch) as (keyof FlatNodeData)[]).every(key => Object.is(node[key], patch[key]))) return state;
  const previous = edits.get(state);
  const buckets = previous?.buckets.slice() ?? [];
  const slot = bucketIndex(id);
  const updated = { ...node, ...patch };
  buckets[slot] = new Map(buckets[slot]).set(id, updated);
  const index = { base: previous?.base ?? state.nodes, buckets };
  let record: FlatTreeState["nodes"] | undefined;
  const next = {
    rootId: state.rootId,
    get nodes() { return record ??= materialize(index); }
  };
  edits.set(next, index);
  const dated = datedIds.get(state);
  if (dated) {
    if (id === state.rootId || (node.dueDate == null) === (updated.dueDate == null)) datedIds.set(next, dated);
    else datedIds.set(next, updated.dueDate == null ? dated.filter(item => item !== id) : [...dated, id]);
  }
  return next;
}

export function insertNode(
  state: FlatTreeState,
  parentId: string,
  node: FlatNodeData,
  position: number
): FlatTreeState {
  if (!hasNode(state, parentId)) return state;
  const next = cloneState(state);
  cloneNode(next, parentId);
  const parent = next.nodes[parentId];
  const pos = Math.max(0, Math.min(position, parent.childIds.length));
  parent.childIds.splice(pos, 0, node.id);
  next.nodes[node.id] = { ...node, parentId, position: pos };
  normalizePositions(next, parentId);
  return next;
}

export function removeNode(
  state: FlatTreeState,
  id: string
): FlatTreeState {
  return removeNodes(state, [id]);
}

/** Delete a selection and its subtrees with one immutable map copy. */
export function removeNodes(state: FlatTreeState, ids: Iterable<string>): FlatTreeState {
  const deletingIds = getTopLevelNodeIds(state, ids).filter(id => getParentId(state, id));
  if (!deletingIds.length) return state;
  const next = cloneState(state);
  const parentIds = new Set(deletingIds.map(id => getParentId(state, id)!));
  const stack = [...deletingIds];
  while (stack.length) {
    const id = stack.pop()!;
    const node = next.nodes[id];
    if (!node) continue;
    for (const childId of node.childIds) stack.push(childId);
    delete next.nodes[id];
  }
  for (const parentId of parentIds) {
    cloneNode(next, parentId);
    next.nodes[parentId].childIds = next.nodes[parentId].childIds.filter(id => next.nodes[id]);
    normalizePositions(next, parentId);
  }
  return next;
}

export function replaceNode(
  state: FlatTreeState,
  id: string,
  replacement: FlatNodeData
): FlatTreeState {
  const current = getNode(state, id);
  if (!current) return state;
  if (id !== replacement.id && hasNode(state, replacement.id)) return state;

  const next = cloneState(state);
  const replacementParentId = replacement.parentId ?? current.parentId;
  const replacementNode = {
    ...replacement,
    parentId: replacementParentId,
    childIds: [...replacement.childIds]
  };

  delete next.nodes[id];
  next.nodes[replacement.id] = replacementNode;

  if (replacementParentId && next.nodes[replacementParentId]) {
    cloneNode(next, replacementParentId);
    next.nodes[replacementParentId].childIds = next.nodes[replacementParentId].childIds.map(childId =>
      childId === id ? replacement.id : childId
    );
    normalizePositions(next, replacementParentId);
  }

  for (const childId of replacementNode.childIds) {
    const child = next.nodes[childId];
    if (child?.parentId === id) {
      next.nodes[childId] = { ...child, parentId: replacement.id };
    }
  }

  return {
    nodes: next.nodes,
    rootId: state.rootId === id ? replacement.id : state.rootId
  };
}

export function moveNode(
  state: FlatTreeState,
  id: string,
  newParentId: string,
  position: number
): FlatTreeState {
  const node = getNode(state, id);
  if (!node || id === state.rootId || id === newParentId) return state;
  if (!node.parentId || !hasNode(state, newParentId)) return state;

  // Check if newParent is a descendant of node (circular move)
  if (isDescendant(state, id, newParentId)) return state;

  const next = cloneState(state);
  cloneNode(next, node.parentId);
  if (node.parentId !== newParentId) cloneNode(next, newParentId);

  const oldParent = next.nodes[node.parentId];
  const newParent = next.nodes[newParentId];
  oldParent.childIds = oldParent.childIds.filter(cid => cid !== id);
  const nextPosition = Math.max(0, Math.min(position, newParent.childIds.length));
  newParent.childIds.splice(nextPosition, 0, id);
  next.nodes[id] = { ...node, parentId: newParentId, position: nextPosition };

  normalizePositions(next, node.parentId);
  if (node.parentId !== newParentId) normalizePositions(next, newParentId);
  return next;
}

export function getTopLevelNodeIds(state: FlatTreeState, ids: Iterable<string>): string[] {
  const uniqueIds = [...new Set(ids)].filter(id => id !== state.rootId && hasNode(state, id));
  const selectedIds = new Set(uniqueIds);
  return uniqueIds.filter(id => {
    let parentId = getParentId(state, id);
    while (parentId) {
      if (selectedIds.has(parentId)) return false;
      parentId = getParentId(state, parentId);
    }
    return true;
  });
}

export function moveNodes(
  state: FlatTreeState,
  ids: Iterable<string>,
  newParentId: string,
  position: number
): FlatTreeState {
  const movingIds = getTopLevelNodeIds(state, ids);
  const newParent = getNode(state, newParentId);
  if (movingIds.length === 0 || !newParent) return state;
  if (movingIds.some(id => id === newParentId || isDescendant(state, id, newParentId))) return state;

  const movingIdSet = new Set(movingIds);
  const affectedParentIds = new Set<string>([newParentId]);
  for (const id of movingIds) {
    const parentId = getParentId(state, id);
    if (!parentId) return state;
    affectedParentIds.add(parentId);
  }

  const next = cloneState(state);
  for (const parentId of affectedParentIds) cloneNode(next, parentId);

  for (const parentId of affectedParentIds) {
    next.nodes[parentId].childIds = next.nodes[parentId].childIds.filter(id => !movingIdSet.has(id));
  }

  const targetChildren = next.nodes[newParentId].childIds;
  const targetPosition = Math.max(0, Math.min(position, targetChildren.length));
  targetChildren.splice(targetPosition, 0, ...movingIds);
  for (const id of movingIds) {
    next.nodes[id] = { ...next.nodes[id], parentId: newParentId };
  }
  for (const parentId of affectedParentIds) normalizePositions(next, parentId);
  return next;
}

export function getFlatNodeDepth(state: FlatTreeState, id: string, limit = Infinity): number {
  let depth = 0;
  let current = getNode(state, id);
  while (depth < limit && current?.parentId && current.parentId !== state.rootId) {
    depth += 1;
    current = getNode(state, current.parentId);
  }
  return depth;
}

/** Find the previous node that can receive exactly one level of indentation. */
export function getIndentTargetId(
  state: FlatTreeState,
  visibleIds: string[],
  currentId: string
): string | undefined {
  const currentIndex = visibleIds.indexOf(currentId);
  const current = getNode(state, currentId);
  if (!current || currentIndex <= 0 || currentId === state.rootId) return undefined;

  const currentDepth = getFlatNodeDepth(state, currentId);
  let candidate = getNode(state, visibleIds[currentIndex - 1]);
  if (!candidate) return undefined;

  let candidateDepth = getFlatNodeDepth(state, candidate.id);
  if (candidateDepth < currentDepth) return undefined;
  while (candidate.parentId && candidateDepth > currentDepth) {
    candidate = getNode(state, candidate.parentId);
    if (!candidate) return undefined;
    candidateDepth -= 1;
  }

  return candidateDepth === currentDepth ? candidate.id : undefined;
}

export function moveNodeInside(
  state: FlatTreeState,
  id: string,
  newParentId: string
): FlatTreeState {
  const parent = getNode(state, newParentId);
  if (!parent) return state;
  const expanded = parent.collapsed ? updateNode(state, newParentId, { collapsed: false }) : state;
  return moveNode(expanded, id, newParentId, parent.childIds.length);
}

// ─── Queries ──────────────────────────────────────────────────────

export function getNode(state: FlatTreeState, id: string): FlatNodeData | undefined {
  const index = edits.get(state);
  const base = index?.base ?? state.nodes;
  return Object.hasOwn(base, id) ? index?.buckets[bucketIndex(id)]?.get(id) ?? base[id] : undefined;
}

export function getParentId(state: FlatTreeState, id: string): string | null {
  return getNode(state, id)?.parentId ?? null;
}

export function getSiblingIndex(state: FlatTreeState, id: string): number | undefined {
  const parentId = getParentId(state, id);
  const index = parentId ? getNode(state, parentId)?.childIds.indexOf(id) : undefined;
  return index === -1 ? undefined : index;
}

export function isDescendant(state: FlatTreeState, ancestorId: string, id: string): boolean {
  if (!hasNode(state, ancestorId)) return false;
  let parentId = getParentId(state, id);
  while (parentId) {
    if (parentId === ancestorId) return true;
    parentId = getParentId(state, parentId);
  }
  return false;
}

export function hasNode(state: FlatTreeState, id: string): boolean {
  return Object.hasOwn(edits.get(state)?.base ?? state.nodes, id);
}
