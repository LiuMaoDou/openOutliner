import { getDatedNodeIds, getNode, hasNode, type FlatTreeState } from "./flatTree";
import type { OutlineNode } from "./api";
import { getSystemWorkspace } from "../backend/shared/systemWorkspaces"

export function getDueReminderCutoff(now = new Date()): string {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return [
    tomorrow.getFullYear(),
    String(tomorrow.getMonth() + 1).padStart(2, "0"),
    String(tomorrow.getDate()).padStart(2, "0")
  ].join("-");
}

export function getDueReminderNodes(state: FlatTreeState | null, cutoff: string, allNodes: OutlineNode[] = []) {
  const currentWorkspaceId = state ? getNode(state, state.rootId)?.workspaceId : undefined;
  const nodes = [
    ...allNodes.filter(node => node.workspaceId !== currentWorkspaceId && (!state || !hasNode(state, node.id))),
    ...(state ? getDatedNodeIds(state).map(id => getNode(state, id)!) : [])
  ];
  return nodes
    .filter(node => !node.done && node.dueDate !== null && node.dueDate <= cutoff && getSystemWorkspace(node.workspaceId))
    .sort((left, right) => (left.dueDate ?? "").localeCompare(right.dueDate ?? "")
      || left.position - right.position
      || left.title.localeCompare(right.title)
      || left.id.localeCompare(right.id));
}
