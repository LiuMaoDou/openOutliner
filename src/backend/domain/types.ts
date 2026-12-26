export type FieldType = "text" | "number" | "date" | "checkbox" | "select";

export interface Workspace {
  id: string;
  name: string;
  icon: string;
  folderId: string | null;
  parentWorkspaceId: string | null;
  position: number;
  rootNodeId: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceFolder {
  id: string;
  name: string;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface OutlineNode {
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
}

export interface RecycleBinEntry {
  node: OutlineNode;
  descendants: OutlineNode[];
  workspace: Workspace;
  completedAt: string;
}

export interface Tag {
  id: string;
  workspaceId: string;
  name: string;
  color: string;
  createdAt: string;
}

export interface FieldDefinition {
  id: string;
  workspaceId: string;
  tagId: string;
  name: string;
  type: FieldType;
  options: string | null;
  createdAt: string;
}

export interface FieldValue {
  nodeId: string;
  fieldId: string;
  value: string;
  updatedAt: string;
}

export interface OutlineTreeNode extends OutlineNode {
  tags: Tag[];
  fieldValues: FieldValue[];
  children: OutlineTreeNode[];
}

export interface InboxPlanningGroup {
  workspaceId: string
  name: string
  items: (Pick<OutlineNode, "id" | "title" | "dueDate" | "done"> & { depth: number })[]
}

export interface TaggedNodePathSegment {
  id: string;
  title: string;
  position: number;
}

export interface TaggedNodeResult {
  node: OutlineNode;
  tags: Tag[];
  workspace: Workspace;
  path: TaggedNodePathSegment[];
}

export interface TaggedNodeGroup {
  name: string;
  color: string;
  results: TaggedNodeResult[];
}

export interface CreateNodeInput {
  /** Optional reserved UUID for durable browser creation intents. */
  id?: string;
  parentId: string;
  title: string;
  body?: string;
  knowledge?: string | null;
  position?: number;
  done?: boolean;
}

export interface UpdateNodeInput {
  expected?: { title?: string; knowledge?: string | null };
  title?: string;
  body?: string;
  knowledge?: string | null;
  dueDate?: string | null;
  done?: boolean;
  collapsed?: boolean;
}
