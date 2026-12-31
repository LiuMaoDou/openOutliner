import { resolveTagColor, tagColorForName } from "../shared/tagColors.js";
import { getSystemWorkspace, systemWorkspaces, todayWorkspace, type SystemWorkspace } from "../shared/systemWorkspaces.js"
import { snapshot as syncSnapshot, validateTrees } from "../shared/sync.js";
import { canAddOutlineDivider, formatOutlineTitle, splitOutlineLines, splitOutlineTitle } from "../shared/outlineTitle.js";
export { morandiTagColors, tagColorForName } from "../shared/tagColors.js";

const randomUUID = () => globalThis.crypto.randomUUID();
import type { SqlDatabase, SqlValue } from "../shared/sql.js";
import type {
  CreateNodeInput,
  FieldDefinition,
  FieldType,
  FieldValue,
  InboxPlanningGroup,
  OutlineNode,
  OutlineTreeNode,
  RecycleBinEntry,
  Tag,
  TaggedNodeGroup,
  TaggedNodeResult,
  UpdateNodeInput,
  Workspace,
  WorkspaceFolder
} from "../domain/types.js";

type Row = Record<string, unknown>;
type SiblingPosition = Pick<OutlineNode, "id" | "parentId" | "position">;
const siblingOrder = "position ASC, created_at ASC, id ASC";
const systemWorkspaceIds = systemWorkspaces.map(workspace => workspace.id)
const systemWorkspaceIdParameters = systemWorkspaceIds.map(() => "?").join(", ")

function outlineHistoryDelta(before: OutlineNodeSnapshot[], after: OutlineNodeSnapshot[]): [OutlineHistoryDelta, OutlineHistoryDelta] {
  const beforeById = new Map(before.map(node => [node.id, node]));
  const afterById = new Map(after.map(node => [node.id, node]));
  const beforeDelta: OutlineHistoryDelta = { version: 2, nodes: {} };
  const afterDelta: OutlineHistoryDelta = { version: 2, nodes: {} };
  for (const id of new Set([...beforeById.keys(), ...afterById.keys()])) {
    const previous = beforeById.get(id);
    const next = afterById.get(id);
    if (!previous || !next) {
      beforeDelta.nodes[id] = previous ?? null;
      afterDelta.nodes[id] = next ?? null;
      continue;
    }
    const keys = (Object.keys(next) as (keyof OutlineNodeSnapshot)[]).filter(key => previous[key] !== next[key]);
    if (keys.length === 0) continue;
    beforeDelta.nodes[id] = Object.fromEntries(keys.map(key => [key, previous[key]]));
    afterDelta.nodes[id] = Object.fromEntries(keys.map(key => [key, next[key]]));
  }
  return [beforeDelta, afterDelta];
}

function mergeHistoryDeltas(first: OutlineHistoryDelta, second: OutlineHistoryDelta): OutlineHistoryDelta {
  const nodes = { ...first.nodes };
  for (const [id, fields] of Object.entries(second.nodes)) {
    nodes[id] = fields === null ? null : { ...nodes[id], ...fields };
  }
  return { version: 2, nodes };
}


interface OutlineNodeSnapshot {
  id: string;
  parentId: string | null;
  position: number;
  title: string;
  body: string;
  knowledge: string | null;
  dueDate: string | null;
  done: boolean;
  collapsed: boolean;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface OutlineHistoryDelta {
  version: 2;
  nodes: Record<string, Partial<OutlineNodeSnapshot> | null>;
}

export interface OutlineHistoryState {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
}

export interface OutlineHistoryResult {
  tree: OutlineTreeNode;
  history: OutlineHistoryState;
}

const outlineHistoryLimit = 100;
const outlineHistoryByteLimit = 8 * 1024 * 1024;
const outlineHistoryCoalesceWindowMs = 1500;

const workspaceIcons = [
  "album",
  "archive",
  "badge-check",
  "book-open",
  "briefcase-business",
  "calendar-days",
  "chart-no-axes-combined",
  "circle-dot",
  "clipboard-list",
  "cloud",
  "code-xml",
  "compass",
  "database",
  "folder-tree",
  "gem",
  "goal",
  "grid-3x3",
  "heart",
  "layers",
  "layout-dashboard",
  "lightbulb",
  "map",
  "message-square",
  "notebook-tabs",
  "palette",
  "panel-top",
  "rocket",
  "sparkles",
  "square-pen",
  "star",
  "sun",
  "target",
  "telescope",
  "timer",
  "zap"
];

export class OutlinerService {
  private transactionDepth = 0;
  private outlineHistorySuppressionDepth = 0;

  constructor(private readonly db: SqlDatabase) {}

  importTransaction<T>(fn: () => T): T {
    return this.transaction(fn);
  }

  importOutlineBatch<T>(workspaceId: string, fn: () => T): T {
    return this.recordOutlineMutation(workspaceId, "Import outline", null, () => this.withoutOutlineHistory(fn));
  }

  ensureSeedData(): Workspace {
    const existing = this.listWorkspaces()[0];
    if (existing) return existing;

    const workspace = this.createWorkspace("OpenOutliner Demo");
    this.withoutOutlineHistory(() => {
      const inbox = this.createNode({
        parentId: workspace.rootNodeId,
        title: "Inbox",
        body: "Capture ideas here before organizing them."
      });
      this.createNode({ parentId: inbox.id, title: "Press Enter to add a sibling" });
      this.createNode({ parentId: inbox.id, title: "Use Tab and Shift+Tab to change depth" });
      const project = this.createNode({
        parentId: workspace.rootNodeId,
        title: "LLM workspace",
        body: "MCP and CLI share the same local SQLite data."
      });
      this.setNodeTag(project.id, "project");
      this.createNode({ parentId: project.id, title: "Expose search_nodes over MCP" });
      this.createNode({ parentId: project.id, title: "Export outline to Markdown and OPML" });
    });
    return workspace;
  }

  listWorkspaces(): Workspace[] {
    return this.db
      .prepare("SELECT * FROM workspaces ORDER BY parent_workspace_id ASC, folder_id ASC, position ASC, created_at ASC, id ASC")
      .all()
      .map(rowToWorkspace);
  }

  listWorkspaceFolders(): WorkspaceFolder[] {
    return this.db
      .prepare("SELECT * FROM workspace_folders ORDER BY position ASC, created_at ASC, id ASC")
      .all()
      .map(rowToWorkspaceFolder);
  }

  mergeWorkspaceFolders(): Workspace[] {
    return this.transaction(() => {
      const folders = this.listWorkspaceFolders();
      if (!folders.length) return this.listWorkspaces();

      // Keep IDs and timestamps stable so replicas upgrading the same folders can sync.
      const workspaceExists = this.db.prepare("SELECT 1 FROM workspaces WHERE id = ?");
      const nodeExists = this.db.prepare("SELECT 1 FROM nodes WHERE id = ?");
      const insertWorkspace = this.db.prepare(
        "INSERT INTO workspaces (id, name, position, root_node_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
      );
      const insertRoot = this.db.prepare(
        "INSERT INTO nodes (id, workspace_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
      );
      const reparent = this.db.prepare(
        "UPDATE workspaces SET parent_workspace_id = COALESCE(parent_workspace_id, ?), folder_id = NULL WHERE folder_id = ?"
      );
      let position = this.nextWorkspacePosition(null, null);
      for (const folder of folders) {
        let id = folder.id;
        while (getSystemWorkspace(id) || workspaceExists.get(id)) id = `folder:${id}`;
        let rootId = `folder-root:${id}`;
        while (nodeExists.get(rootId)) rootId = `folder-root:${rootId}`;
        insertWorkspace.run(id, folder.name, position++, rootId, folder.createdAt, folder.updatedAt);
        insertRoot.run(rootId, id, folder.name, folder.createdAt, folder.updatedAt);
        reparent.run(id, folder.id);
      }
      this.db.exec("DELETE FROM workspace_folders;");
      return this.listWorkspaces();
    });
  }

  createWorkspaceFolder(name: string): WorkspaceFolder {
    const trimmed = name.trim();
    if (!trimmed) throw new ValidationError("Folder name is required.");
    const position = number((this.db.prepare("SELECT COUNT(*) AS count FROM workspace_folders").get() as Row).count);
    const id = randomUUID();
    const now = timestamp();

    this.db
      .prepare("INSERT INTO workspace_folders (id, name, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, trimmed, position, now, now);
    return this.getWorkspaceFolder(id);
  }

  getWorkspaceFolder(id: string): WorkspaceFolder {
    const row = this.db.prepare("SELECT * FROM workspace_folders WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new NotFoundError(`Workspace folder not found: ${id}`);
    return rowToWorkspaceFolder(row);
  }

  updateWorkspaceFolder(id: string, input: { name?: string }): WorkspaceFolder {
    this.getWorkspaceFolder(id);
    const name = input.name?.trim();
    if (!name) throw new ValidationError("Folder name is required.");
    this.db.prepare("UPDATE workspace_folders SET name = ?, updated_at = ? WHERE id = ?").run(name, timestamp(), id);
    return this.getWorkspaceFolder(id);
  }

  deleteWorkspaceFolder(id: string): { deleted: string } {
    this.getWorkspaceFolder(id);
    this.db.prepare("DELETE FROM workspace_folders WHERE id = ?").run(id);
    return { deleted: id };
  }

  createWorkspaceInFolder(name: string, folderName: string, icon?: string): Workspace {
    const trimmedFolderName = folderName.trim();
    if (!trimmedFolderName) throw new ValidationError("Folder name is required.");

    return this.transaction(() => {
      const folder = this.findWorkspaceFolderByName(trimmedFolderName) ?? this.createWorkspaceFolder(trimmedFolderName);
      return this.createWorkspace(name, icon, folder.id);
    });
  }

  createWorkspace(name: string, icon?: string, folderId?: string | null, parentWorkspaceId?: string | null): Workspace {
    return this.createWorkspaceWithIds(randomUUID(), randomUUID(), name, icon, folderId, parentWorkspaceId);
  }

  ensureTodayWorkspace(): Workspace {
    return this.ensureSystemWorkspace(todayWorkspace)
  }

  ensureSystemWorkspace(workspace: SystemWorkspace): Workspace {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(workspace.id) as Row | undefined
      return existing ? rowToWorkspace(existing)
        : this.createWorkspaceWithIds(workspace.id, workspace.rootNodeId, workspace.name, workspace.icon)
    })
  }

  private createWorkspaceWithIds(workspaceId: string, rootNodeId: string, name: string, icon?: string,
    folderId?: string | null, parentWorkspaceId?: string | null): Workspace {
    // Identical built-in rows can be created offline on different devices and merged without an insertion conflict.
    const isSystemWorkspace = !!getSystemWorkspace(workspaceId)
    const now = isSystemWorkspace ? "1970-01-01T00:00:00.000Z" : timestamp();
    const workspaceIcon = normalizeWorkspaceIcon(icon);
    const normalizedParentWorkspaceId = this.normalizeWorkspaceParentId(parentWorkspaceId);
    const normalizedFolderId = normalizedParentWorkspaceId ? null : this.normalizeWorkspaceFolderId(folderId);
    const position = isSystemWorkspace ? -1 : this.nextWorkspacePosition(normalizedFolderId, normalizedParentWorkspaceId);

    this.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO workspaces (id, name, icon, folder_id, parent_workspace_id, position, root_node_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(workspaceId, name, workspaceIcon, normalizedFolderId, normalizedParentWorkspaceId, position, rootNodeId, now, now);
      this.db
        .prepare(
          `INSERT INTO nodes
            (id, workspace_id, parent_id, position, title, body, done, collapsed, created_at, updated_at)
           VALUES (?, ?, NULL, 0, ?, '', 0, 0, ?, ?)`
        )
        .run(rootNodeId, workspaceId, name, now, now);
    });

    return this.getWorkspace(workspaceId);
  }

  convertNodeToWorkspace(id: string, name?: string): Workspace {
    const node = this.getNode(id);
    const sourceWorkspace = this.getWorkspace(node.workspaceId);
    if (sourceWorkspace.rootNodeId === id) {
      throw new ValidationError("Workspace root nodes cannot be converted.");
    }

    const workspaceId = randomUUID();
    const workspaceName = name?.trim() || splitOutlineTitle(node.title).text.trim() || "Untitled Workspace";
    const workspaceIcon = normalizeWorkspaceIcon("layers");
    const workspacePosition = this.nextWorkspacePosition(null, sourceWorkspace.id);
    const now = timestamp();
    const nodeTagRows = this.db
      .prepare(
        `WITH RECURSIVE subtree(id) AS (
          SELECT id FROM nodes WHERE id = ? AND deleted_at IS NULL
          UNION ALL
          SELECT nodes.id FROM nodes JOIN subtree ON nodes.parent_id = subtree.id
          WHERE nodes.deleted_at IS NULL
        )
        SELECT node_tags.node_id, tags.* FROM node_tags
        JOIN tags ON tags.id = node_tags.tag_id
        WHERE node_tags.node_id IN (SELECT id FROM subtree)`
      )
      .all(id) as Row[];
    const fieldValueRows = this.db
      .prepare(
        `WITH RECURSIVE subtree(id) AS (
          SELECT id FROM nodes WHERE id = ? AND deleted_at IS NULL
          UNION ALL
          SELECT nodes.id FROM nodes JOIN subtree ON nodes.parent_id = subtree.id
          WHERE nodes.deleted_at IS NULL
        )
        SELECT field_values.* FROM field_values
        WHERE field_values.node_id IN (SELECT id FROM subtree)`
      )
      .all(id) as Row[];

    const tagRowsById = new Map<string, Row>();
    for (const row of nodeTagRows) tagRowsById.set(text(row.id), row);

    const referencedFieldRowsById = new Map<string, Row>();
    for (const valueRow of fieldValueRows) {
      const fieldId = text(valueRow.field_id);
      const fieldRow = this.db.prepare("SELECT * FROM field_definitions WHERE id = ?").get(fieldId) as Row | undefined;
      if (!fieldRow) continue;
      referencedFieldRowsById.set(fieldId, fieldRow);
      const tagId = text(fieldRow.tag_id);
      if (!tagRowsById.has(tagId)) {
        const tagRow = this.db.prepare("SELECT * FROM tags WHERE id = ?").get(tagId) as Row | undefined;
        if (tagRow) tagRowsById.set(tagId, tagRow);
      }
    }

    const fieldRowsById = new Map(referencedFieldRowsById);
    for (const tagId of tagRowsById.keys()) {
      for (const fieldRow of this.db
        .prepare("SELECT * FROM field_definitions WHERE tag_id = ? ORDER BY created_at ASC")
        .all(tagId) as Row[]) {
        fieldRowsById.set(text(fieldRow.id), fieldRow);
      }
    }

    this.transaction(() => {
      this.db.prepare("DELETE FROM outline_history WHERE workspace_id = ?").run(sourceWorkspace.id);
      this.db
        .prepare(
          "INSERT INTO workspaces (id, name, icon, folder_id, parent_workspace_id, position, root_node_id, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)"
        )
        .run(workspaceId, workspaceName, workspaceIcon, sourceWorkspace.id, workspacePosition, id, now, now);

      const tagIds = new Map<string, string>();
      for (const [sourceTagId, row] of tagRowsById) {
        const nextTagId = randomUUID();
        tagIds.set(sourceTagId, nextTagId);
        this.db
          .prepare("INSERT INTO tags (id, workspace_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(nextTagId, workspaceId, text(row.name), text(row.color), now);
      }

      const fieldIds = new Map<string, string>();
      for (const [sourceFieldId, row] of fieldRowsById) {
        const nextTagId = tagIds.get(text(row.tag_id));
        if (!nextTagId) continue;
        const nextFieldId = randomUUID();
        fieldIds.set(sourceFieldId, nextFieldId);
        this.db
          .prepare(
            `INSERT INTO field_definitions
              (id, workspace_id, tag_id, name, type, options, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            nextFieldId,
            workspaceId,
            nextTagId,
            text(row.name),
            text(row.type),
            nullableText(row.options),
            now
          );
      }

      for (const row of nodeTagRows) {
        const nextTagId = tagIds.get(text(row.id));
        if (!nextTagId) continue;
        this.db
          .prepare("INSERT INTO node_tags (node_id, tag_id) VALUES (?, ?)")
          .run(text(row.node_id), nextTagId);
        this.db
          .prepare("DELETE FROM node_tags WHERE node_id = ? AND tag_id = ?")
          .run(text(row.node_id), text(row.id));
      }

      for (const row of fieldValueRows) {
        const nextFieldId = fieldIds.get(text(row.field_id));
        if (!nextFieldId) continue;
        this.db
          .prepare("INSERT INTO field_values (node_id, field_id, value, updated_at) VALUES (?, ?, ?, ?)")
          .run(text(row.node_id), nextFieldId, text(row.value), now);
        this.db
          .prepare("DELETE FROM field_values WHERE node_id = ? AND field_id = ?")
          .run(text(row.node_id), text(row.field_id));
      }

      this.db
        .prepare(
          `WITH RECURSIVE subtree(id) AS (
            SELECT id FROM nodes WHERE id = ? AND deleted_at IS NULL
            UNION ALL
            SELECT nodes.id FROM nodes JOIN subtree ON nodes.parent_id = subtree.id
            WHERE nodes.deleted_at IS NULL
          )
          UPDATE nodes SET workspace_id = ?, updated_at = ? WHERE id IN (SELECT id FROM subtree)`
        )
        .run(id, workspaceId, now);
      this.db
        .prepare("UPDATE nodes SET parent_id = NULL, position = 0, title = ?, updated_at = ? WHERE id = ?")
        .run(workspaceName, now, id);
      this.db
        .prepare(
          `UPDATE nodes
           SET position = position - 1, updated_at = ?
           WHERE workspace_id = ? AND parent_id IS ? AND deleted_at IS NULL AND position > ?`
        )
        .run(now, sourceWorkspace.id, node.parentId, node.position);
      this.db.prepare("UPDATE workspaces SET updated_at = ? WHERE id = ?").run(now, sourceWorkspace.id);
    });

    return this.getWorkspace(workspaceId);
  }

  getWorkspace(id: string): Workspace {
    const row = this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new NotFoundError(`Workspace not found: ${id}`);
    return rowToWorkspace(row);
  }

  updateWorkspace(id: string, input: { name?: string; folderId?: string | null; parentWorkspaceId?: string | null }): Workspace {
    const systemWorkspace = getSystemWorkspace(id)
    if (systemWorkspace) throw new ValidationError(`${systemWorkspace.name} is a built-in list and cannot be renamed or moved.`)
    let workspace = this.getWorkspace(id);
    const name = input.name?.trim();
    const hasName = input.name !== undefined;
    if (hasName && !name) throw new ValidationError("Workspace name is required.");
    const hasFolder = input.folderId !== undefined;
    const hasParent = input.parentWorkspaceId !== undefined;
    const parentWorkspaceId = hasParent ? this.normalizeWorkspaceParentId(input.parentWorkspaceId, id) : workspace.parentWorkspaceId;
    const folderId = hasParent
      ? parentWorkspaceId ? null : hasFolder ? this.normalizeWorkspaceFolderId(input.folderId) : null
      : hasFolder ? this.normalizeWorkspaceFolderId(input.folderId) : workspace.folderId;
    const nextName = hasName ? name ?? workspace.name : workspace.name;
    // Blurring the workspace switcher submits even when nothing was typed.
    // Do not turn a selection into an edit to the workspace and its root.
    if (!hasFolder && !hasParent && nextName === workspace.name) return workspace
    const now = timestamp();

    if (hasFolder || hasParent) {
      workspace = this.moveWorkspace(id, folderId, Number.MAX_SAFE_INTEGER, parentWorkspaceId);
    }

    this.transaction(() => {
      this.db
        .prepare("UPDATE workspaces SET name = ?, updated_at = ? WHERE id = ?")
        .run(nextName, now, id);
      if (hasName) {
        this.db
          .prepare("UPDATE nodes SET title = ?, updated_at = ? WHERE id = ?")
          .run(nextName, now, workspace.rootNodeId);
      }
    });

    return this.getWorkspace(id);
  }

  moveWorkspace(id: string, folderId: string | null, position: number, parentWorkspaceId: string | null = null): Workspace {
    const systemWorkspace = getSystemWorkspace(id)
    if (systemWorkspace) throw new ValidationError(`${systemWorkspace.name} is a built-in list and cannot be moved.`)
    const workspace = this.getWorkspace(id);
    const nextParentWorkspaceId = this.normalizeWorkspaceParentId(parentWorkspaceId, id);
    const nextFolderId = nextParentWorkspaceId ? null : this.normalizeWorkspaceFolderId(folderId);
    const now = timestamp();

    this.transaction(() => {
      const siblings = this.db.prepare(
        `SELECT id FROM workspaces WHERE folder_id IS ? AND parent_workspace_id IS ? AND id NOT IN (?, ${systemWorkspaceIdParameters})
         ORDER BY position ASC, created_at ASC, id ASC`
      );
      const setPosition = this.db.prepare("UPDATE workspaces SET position = ?, updated_at = ? WHERE id = ? AND position != ?");
      const target = siblings.all(nextFolderId, nextParentWorkspaceId, id, ...systemWorkspaceIds);
      const targetPosition = clamp(position, 0, target.length);
      target.splice(targetPosition, 0, { id });
      if (workspace.folderId !== nextFolderId || workspace.parentWorkspaceId !== nextParentWorkspaceId) {
        siblings.all(workspace.folderId, workspace.parentWorkspaceId, id, ...systemWorkspaceIds)
          .forEach((row, index) => setPosition.run(index, now, String(row.id), index));
        this.db.prepare("UPDATE workspaces SET folder_id = ?, parent_workspace_id = ?, updated_at = ? WHERE id = ?")
          .run(nextFolderId, nextParentWorkspaceId, now, id);
      }
      target.forEach((row, index) => setPosition.run(index, now, String(row.id), index));
    });

    return this.getWorkspace(id);
  }

  // The same service runs against browser replicas, which do not issue receipts.
  private tracksDeletions() {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_deletions'").get()
  }

  deleteWorkspace(id: string): { deleted: string } {
    const systemWorkspace = getSystemWorkspace(id)
    if (systemWorkspace) throw new ValidationError(`${systemWorkspace.name} is a built-in list and cannot be deleted.`)
    const workspace = this.getWorkspace(id);
    const now = timestamp();
    this.transaction(() => {
      const deletingWorkspaces = `WITH RECURSIVE workspace_subtree(id) AS (
        SELECT id FROM workspaces WHERE id = ?
        UNION
        SELECT child.id FROM workspaces child
        JOIN workspace_subtree parent ON child.parent_workspace_id = parent.id
      )`;
      if (this.tracksDeletions()) {
        this.db.prepare(`${deletingWorkspaces}
          INSERT INTO sync_deletions (object_type, object_id, created_at, removed_at, device_id, source)
          SELECT 'workspaces', id, created_at, ?, 'server', 'server' FROM workspaces WHERE id IN workspace_subtree
          UNION ALL
          SELECT 'nodes', id, created_at, ?, 'server', 'server' FROM nodes WHERE workspace_id IN workspace_subtree`
        ).run(id, now, now)
      }
      // Older moves left trashed outlines linked to parents in another workspace.
      this.db.prepare(`${deletingWorkspaces}
        UPDATE nodes AS deleted
        SET parent_id = (SELECT root_node_id FROM workspaces WHERE id = deleted.workspace_id), updated_at = ?
        WHERE deleted.deleted_at IS NOT NULL AND deleted.workspace_id NOT IN (SELECT id FROM workspace_subtree)
          AND deleted.parent_id IN (SELECT id FROM nodes WHERE workspace_id IN (SELECT id FROM workspace_subtree))`
      ).run(id, now);
      this.db
        .prepare(`${deletingWorkspaces} DELETE FROM workspaces WHERE id IN (SELECT id FROM workspace_subtree)`)
        .run(id);
      this.db
        .prepare(
          `UPDATE workspaces
           SET position = position - 1, updated_at = ?
           WHERE folder_id IS ? AND parent_workspace_id IS ? AND position > ?`
        )
        .run(now, workspace.folderId, workspace.parentWorkspaceId, workspace.position);
    });
    return { deleted: id };
  }

  replaceAllWorkspaces<T>(build: () => T): T {
    return this.withoutOutlineHistory(() =>
      this.transaction(() => {
        this.db.prepare("DELETE FROM workspaces").run();
        return build();
      })
    );
  }

  getNode(id: string): OutlineNode {
    const row = this.db
      .prepare("SELECT * FROM nodes WHERE id = ? AND deleted_at IS NULL")
      .get(id) as Row | undefined;
    if (!row) throw new NotFoundError(`Node not found: ${id}`);
    return rowToNode(row);
  }

  listChildren(parentId: string): OutlineNode[] {
    return this.db
      .prepare(
        `SELECT * FROM nodes
         WHERE parent_id IS ? AND deleted_at IS NULL
         ORDER BY ${siblingOrder}`
      )
      .all(parentId)
      .map(rowToNode);
  }

  private listSiblingPositions(parentId: string): SiblingPosition[] {
    return this.db.prepare(`SELECT id, parent_id, position FROM nodes
      WHERE parent_id IS ? AND deleted_at IS NULL ORDER BY ${siblingOrder}`)
      .all(parentId).map(row => ({ id: text(row.id), parentId: nullableText(row.parent_id), position: number(row.position) }));
  }

  private writeSiblingPositions(parentId: string, siblings: SiblingPosition[], updatedAt: string): void {
    const update = this.db.prepare("UPDATE nodes SET parent_id = ?, position = ?, updated_at = ? WHERE id = ?");
    siblings.forEach((sibling, position) => {
      if (sibling.parentId !== parentId || sibling.position !== position) update.run(parentId, position, updatedAt, sibling.id);
    });
  }

  createNode(input: CreateNodeInput): OutlineNode {
    const parent = this.getNode(input.parentId);
    const id = input.id ?? randomUUID();
    if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new ValidationError("Invalid node UUID.");
    const existing = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as Row | undefined;
    if (existing) {
      if (existing.deleted_at !== null || existing.workspace_id !== parent.workspaceId || existing.parent_id === null) {
        throw new ValidationError("Reserved node ID is no longer available.");
      }
      return rowToNode(existing);
    }
    return this.transaction(() => {
      const siblings = this.listSiblingPositions(input.parentId);
      const position = clamp(input.position ?? siblings.length, 0, siblings.length);
      // Only a dense tail append leaves every existing sibling untouched.
      const appendOnly = position === siblings.length && siblings.every((row, i) =>
        row.position === i && row.parentId === input.parentId);
      return this.recordOutlineMutation(parent.workspaceId, "Create outline", null, () => {
        const now = timestamp();
        this.db
          .prepare(
            `INSERT INTO nodes
              (id, workspace_id, parent_id, position, title, body, knowledge, done, collapsed, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
          )
          .run(
            id,
            parent.workspaceId,
            input.parentId,
            position,
            input.title ?? "",
            input.body ?? "",
            normalizeKnowledge(input.knowledge ?? null),
            input.done ? 1 : 0,
            now,
            now
          );
        if (!appendOnly) {
          siblings.splice(position, 0, { id, parentId: input.parentId, position });
          this.writeSiblingPositions(input.parentId, siblings, now);
        }
        return this.getNode(id);
      }, appendOnly ? id : undefined);
    });
  }

  updateNode(id: string, input: UpdateNodeInput): OutlineNode {
    const node = this.getNode(id);
    if (node.parentId === null && input.collapsed === true) throw new ValidationError("Workspace root nodes cannot be collapsed.");
    const sets: string[] = [];
    const values: SqlValue[] = [];
    const fields: string[] = [];

    if (input.title !== undefined && input.title !== node.title) {
      sets.push("title = ?");
      values.push(input.title);
      fields.push("title");
    }
    if (input.body !== undefined && input.body !== node.body) {
      sets.push("body = ?");
      values.push(input.body);
      fields.push("body");
    }
    if (input.knowledge !== undefined) {
      const knowledge = normalizeKnowledge(input.knowledge)
      if (knowledge !== node.knowledge) {
        sets.push("knowledge = ?")
        values.push(knowledge)
        fields.push("knowledge")
      }
    }
    for (const field of ["title", "knowledge"] as const) {
      const expected = input.expected?.[field]
      if (fields.includes(field) && expected !== undefined && expected !== node[field]) {
        throw new ValidationError("此条目已在其他位置修改，请复制草稿并重新打开编辑器。")
      }
    }
    if (input.dueDate !== undefined) {
      const dueDate = normalizeDueDate(input.dueDate);
      if (dueDate !== node.dueDate) {
        sets.push("due_date = ?");
        values.push(dueDate);
        fields.push("dueDate");
      }
    }
    if (input.done !== undefined && input.done !== node.done) {
      sets.push("done = ?");
      values.push(input.done ? 1 : 0);
      fields.push("done");
    }
    if (input.collapsed !== undefined && input.collapsed !== node.collapsed) {
      sets.push("collapsed = ?");
      values.push(input.collapsed ? 1 : 0);
      fields.push("collapsed");
    }

    if (sets.length === 0) return node;
    fields.sort();
    const nextDivider = input.title !== undefined ? splitOutlineTitle(input.title).hasDivider : undefined;
    const dividerChanged = nextDivider !== undefined && nextDivider !== splitOutlineTitle(node.title).hasDivider;
    return this.recordOutlineMutation(
      node.workspaceId,
      dividerChanged ? (nextDivider ? "Add dividing line" : "Remove dividing line") : outlineUpdateLabel(fields),
      dividerChanged ? null : `update:${id}:${fields.join(",")}`,
      () => {
        sets.push("updated_at = ?");
        values.push(timestamp(), id);
        this.db.prepare(`UPDATE nodes SET ${sets.join(", ")} WHERE id = ?`).run(...values);
        return this.getNode(id);
      },
      id
    );
  }

  moveNode(id: string, parentId: string, position?: number): OutlineNode {
    const node = this.getNode(id);
    if (node.parentId === null) throw new ValidationError("Workspace root nodes cannot be moved.");
    const nextParent = this.getNode(parentId);
    if (node.id === nextParent.id) throw new ValidationError("A node cannot be moved under itself.");
    if (node.workspaceId !== nextParent.workspaceId) {
      throw new ValidationError("Nodes can only move inside the same workspace.");
    }
    if (this.isDescendant(nextParent.id, node.id)) {
      throw new ValidationError("A node cannot be moved under one of its descendants.");
    }
    return this.repositionNodes([node], nextParent, position, false)[0];
  }

  moveNodes(ids: string[], parentId: string, position?: number, expandParent = false): OutlineNode[] {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) throw new ValidationError("At least one node is required.");

    const selectedIds = new Set(uniqueIds);
    const requestedNodes = uniqueIds.map(id => this.getNode(id));
    const movingNodes = requestedNodes.filter(node => {
      let ancestorId = node.parentId;
      while (ancestorId) {
        if (selectedIds.has(ancestorId)) return false;
        ancestorId = this.getNode(ancestorId).parentId;
      }
      return true;
    });
    const nextParent = this.getNode(parentId);
    if (movingNodes.some(node => !node.parentId)) {
      throw new ValidationError("Workspace root nodes cannot be moved.");
    }
    if (movingNodes.some(node => node.workspaceId !== nextParent.workspaceId)) {
      throw new ValidationError("Nodes can only move inside the same workspace.");
    }
    if (movingNodes.some(node => node.id === nextParent.id || this.isDescendant(nextParent.id, node.id))) {
      throw new ValidationError("Nodes cannot be moved under themselves or their descendants.");
    }

    return this.repositionNodes(movingNodes, nextParent, position, expandParent);
  }

  private repositionNodes(movingNodes: OutlineNode[], nextParent: OutlineNode, position: number | undefined, expandParent: boolean): OutlineNode[] {
    const parentId = nextParent.id;
    const movingIds = movingNodes.map(node => node.id);
    const movingIdSet = new Set(movingIds);
    const affectedParentIds = new Set<string>([parentId]);
    for (const node of movingNodes) affectedParentIds.add(node.parentId as string);

    return this.recordOutlineMutation(
      nextParent.workspaceId,
      movingIds.length === 1 ? "Move outline" : `Move ${movingIds.length} outlines`,
      null,
      () => {
        this.transaction(() => {
          const now = timestamp();
          for (const affectedParentId of affectedParentIds) {
            const children = this.listSiblingPositions(affectedParentId).filter(child => !movingIdSet.has(child.id));
            if (affectedParentId === parentId) {
              const targetPosition = clamp(position ?? children.length, 0, children.length);
              children.splice(targetPosition, 0, ...movingNodes);
            }
            this.writeSiblingPositions(affectedParentId, children, now);
          }
          if (expandParent) {
            this.db.prepare("UPDATE nodes SET collapsed = 0, updated_at = ? WHERE id = ? AND collapsed <> 0").run(now, parentId);
          }
        });

        return movingIds.map(id => this.getNode(id));
      }
    );
  }

  moveNodesToWorkspace(ids: string[], targetWorkspaceId: string): OutlineNode[] {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) throw new ValidationError("At least one node is required.");

    const selectedIds = new Set(uniqueIds);
    const requestedNodes = uniqueIds.map(id => this.getNode(id));
    const movingNodes = requestedNodes.filter(node => {
      let ancestorId = node.parentId;
      while (ancestorId) {
        if (selectedIds.has(ancestorId)) return false;
        ancestorId = this.getNode(ancestorId).parentId;
      }
      return true;
    });
    if (movingNodes.some(node => !node.parentId)) {
      throw new ValidationError("Workspace root nodes cannot be moved.");
    }

    const sourceWorkspaceId = movingNodes[0]?.workspaceId;
    if (!sourceWorkspaceId || movingNodes.some(node => node.workspaceId !== sourceWorkspaceId)) {
      throw new ValidationError("Nodes must come from the same workspace.");
    }
    if (sourceWorkspaceId === targetWorkspaceId) {
      throw new ValidationError("Choose a different workspace.");
    }

    const sourceWorkspace = this.getWorkspace(sourceWorkspaceId);
    const systemWorkspace = getSystemWorkspace(targetWorkspaceId)
    const movingIds = movingNodes.map(node => node.id);
    const placeholders = movingIds.map(() => "?").join(", ");
    const subtreeRows = this.db
      .prepare(
        `WITH RECURSIVE subtree(id) AS (
          SELECT id FROM nodes WHERE id IN (${placeholders}) AND deleted_at IS NULL
          UNION
          SELECT nodes.id FROM nodes JOIN subtree ON nodes.parent_id = subtree.id
          WHERE nodes.deleted_at IS NULL
        )
        SELECT id FROM subtree`
      )
      .all(...movingIds) as Row[];
    const subtreeIds = subtreeRows.map(row => text(row.id));
    const sourceParentIds = [...new Set(movingNodes.map(node => node.parentId as string))];
    const movingIdSet = new Set(movingIds);
    const now = timestamp();

    this.transaction(() => {
      const targetWorkspace = systemWorkspace
        ? this.ensureSystemWorkspace(systemWorkspace)
        : this.getWorkspace(targetWorkspaceId)
      this.db.prepare("DELETE FROM outline_history WHERE workspace_id IN (?, ?)").run(sourceWorkspace.id, targetWorkspace.id);
      this.migrateNodeMetadata(subtreeIds, sourceWorkspace, targetWorkspace, now);

      for (const parentId of sourceParentIds) {
        const siblings = this.listSiblingPositions(parentId).filter(child => !movingIdSet.has(child.id));
        this.writeSiblingPositions(parentId, siblings, now);
      }
      const targetChildren = this.listSiblingPositions(targetWorkspace.rootNodeId);

      this.db
        .prepare(`UPDATE nodes SET workspace_id = ?, updated_at = ? WHERE id IN (${subtreeIds.map(() => "?").join(", ")})`)
        .run(targetWorkspace.id, now, ...subtreeIds);
      this.writeSiblingPositions(targetWorkspace.rootNodeId, [...targetChildren, ...movingNodes], now);
      this.db
        .prepare("UPDATE workspaces SET updated_at = ? WHERE id IN (?, ?)")
        .run(now, sourceWorkspace.id, targetWorkspace.id);
    });

    return movingIds.map(id => this.getNode(id));
  }

  deleteNode(id: string): { deleted: string[] } {
    return this.deleteNodes([id]);
  }

  deleteNodes(ids: string[]): { deleted: string[] } {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) throw new ValidationError("At least one node is required.");

    const selectedIds = new Set(uniqueIds);
    const requestedNodes = uniqueIds.map(id => this.getNode(id));
    const workspaceId = requestedNodes[0]?.workspaceId;
    if (!workspaceId || requestedNodes.some(node => node.workspaceId !== workspaceId)) {
      throw new ValidationError("Nodes must come from the same workspace.");
    }
    const workspace = this.getWorkspace(workspaceId);
    if (requestedNodes.some(node => workspace.rootNodeId === node.id)) {
      throw new ValidationError("Workspace root nodes cannot be deleted.");
    }

    const deletingNodes = requestedNodes.filter(node => {
      let ancestorId = node.parentId;
      while (ancestorId) {
        if (selectedIds.has(ancestorId)) return false;
        ancestorId = this.getNode(ancestorId).parentId;
      }
      return true;
    });
    const deletingIds = deletingNodes.map(node => node.id);
    const placeholders = deletingIds.map(() => "?").join(", ");
    // Deleted timestamps identify one deletion batch, including when two deletions
    // happen within the same millisecond. Older deleted descendants stay deleted.
    const latestDeletion = this.db.prepare("SELECT MAX(deleted_at) AS deleted_at FROM nodes").get() as Row;
    const lastDeletedAt = Date.parse(text(latestDeletion.deleted_at));
    const now = new Date(Math.max(Date.now(), Number.isFinite(lastDeletedAt) ? lastDeletedAt + 1 : 0)).toISOString();
    const rows = this.db
      .prepare(
        `WITH RECURSIVE subtree(id) AS (
          SELECT id FROM nodes WHERE id IN (${placeholders}) AND deleted_at IS NULL
          UNION
          SELECT nodes.id FROM nodes JOIN subtree ON nodes.parent_id = subtree.id
          WHERE nodes.deleted_at IS NULL
        )
        SELECT id FROM subtree`
      )
      .all(...deletingIds) as Row[];

    return this.recordOutlineMutation(workspaceId, "Delete outline", null, () => {
      this.transaction(() => {
        this.db
          .prepare(
            `WITH RECURSIVE subtree(id) AS (
              SELECT id FROM nodes WHERE id IN (${placeholders}) AND deleted_at IS NULL
              UNION
              SELECT nodes.id FROM nodes JOIN subtree ON nodes.parent_id = subtree.id
              WHERE nodes.deleted_at IS NULL
            )
            UPDATE nodes SET deleted_at = ?, updated_at = ? WHERE id IN (SELECT id FROM subtree)`
          )
          .run(...deletingIds, now, now);

        const updatePosition = this.db.prepare("UPDATE nodes SET position = ?, updated_at = ? WHERE id = ?");
        for (const parentId of new Set(deletingNodes.map(node => node.parentId as string))) {
          this.listChildren(parentId).forEach((child, position) => updatePosition.run(position, now, child.id));
        }
      });

      return { deleted: rows.map(row => text(row.id)) };
    });
  }

  splitNodeByLineBreaks(id: string, title?: string): OutlineNode[] {
    const node = this.getNode(id);
    if (!node.parentId) throw new ValidationError("Workspace root nodes cannot be split.");
    const source = title ?? node.title;
    const { hasDivider } = splitOutlineTitle(source);
    const lines = splitOutlineLines(source);
    if (lines.length < 2) throw new ValidationError("The outline needs at least two non-empty lines.");

    const createdIds = lines.slice(1).map(() => randomUUID());
    const now = timestamp();
    return this.recordOutlineMutation(node.workspaceId, "Split outline", null, () => {
      this.transaction(() => {
        this.db
          .prepare(
            `UPDATE nodes SET position = position + ?, updated_at = ?
             WHERE workspace_id = ? AND parent_id IS ? AND deleted_at IS NULL AND position > ?`
          )
          .run(createdIds.length, now, node.workspaceId, node.parentId, node.position);
        this.db.prepare("UPDATE nodes SET title = ?, updated_at = ? WHERE id = ?")
          .run(formatOutlineTitle(lines[0], hasDivider), now, node.id);

        const insert = this.db.prepare(
          `INSERT INTO nodes (
            id, workspace_id, parent_id, position, title, body, due_date,
            done, collapsed, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, '', NULL, 0, 0, NULL, ?, ?)`
        );
        createdIds.forEach((createdId, index) => {
          insert.run(createdId, node.workspaceId, node.parentId, node.position + index + 1, lines[index + 1], now, now);
        });
        this.db.prepare("UPDATE workspaces SET updated_at = ? WHERE id = ?").run(now, node.workspaceId);
      });
      return [node.id, ...createdIds].map(nodeId => this.getNode(nodeId));
    });
  }

  splitSelectedOutlines(ids: string[]): OutlineNode[] {
    return this.transaction(() => {
      const nodes = this.outlineActionNodes(ids).filter(node => splitOutlineLines(node.title).length >= 2);
      if (nodes.length === 0) return [];
      if (nodes.length === 1) return this.splitNodeByLineBreaks(nodes[0].id);
      return this.recordOutlineMutation(nodes[0].workspaceId, "Split outlines", null, () =>
        this.withoutOutlineHistory(() => nodes.flatMap(node => this.splitNodeByLineBreaks(node.id)))
      );
    });
  }

  setOutlineDividers(ids: string[], enabled: boolean): OutlineNode[] {
    if (typeof enabled !== "boolean") throw new ValidationError("Specify whether to add or remove dividing lines.");
    return this.transaction(() => {
      const hasChildren = this.db.prepare("SELECT 1 FROM nodes WHERE parent_id = ? AND deleted_at IS NULL LIMIT 1");
      const nodes = this.outlineActionNodes(ids).filter(node => enabled
        ? !node.knowledge && canAddOutlineDivider(node.title, node.body, Boolean(hasChildren.get(node.id)))
        : splitOutlineTitle(node.title).hasDivider
      );
      if (nodes.length === 0) return [];
      const update = (node: OutlineNode) => this.updateNode(node.id, {
        title: formatOutlineTitle(splitOutlineTitle(node.title).text, enabled)
      });
      if (nodes.length === 1) return [update(nodes[0])];
      const label = enabled ? "Add dividing lines" : "Remove dividing lines";
      return this.recordOutlineMutation(nodes[0].workspaceId, label, null, () =>
        this.withoutOutlineHistory(() => nodes.map(update))
      );
    });
  }

  private outlineActionNodes(ids: string[]): OutlineNode[] {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id.trim())) {
      throw new ValidationError("Select valid outlines.");
    }
    const nodes = [...new Set(ids)].map(id => this.getNode(id));
    if (nodes.some(node => !node.parentId || node.workspaceId !== nodes[0].workspaceId)) {
      throw new ValidationError("Select outlines from the same workspace.");
    }
    return nodes;
  }

  listScheduledNodes(): OutlineNode[] {
    return this.db.prepare(
      `SELECT nodes.* FROM nodes
       JOIN workspaces ON workspaces.id = nodes.workspace_id
       WHERE nodes.deleted_at IS NULL AND nodes.id != workspaces.root_node_id
         AND nodes.due_date IS NOT NULL
       ORDER BY nodes.due_date ASC, nodes.position ASC, nodes.title ASC, nodes.id ASC`
    ).all().map(rowToNode);
  }

  listInboxPlanningGroups(): InboxPlanningGroup[] {
    const lists = systemWorkspaces.filter(workspace => workspace.key !== "inbox")
    const rows = this.db.prepare(
      `SELECT id, parent_id, title, due_date, done FROM nodes
       WHERE deleted_at IS NULL AND parent_id IS NOT NULL
         AND workspace_id IN (${lists.map(() => "?").join(", ")})
       ORDER BY parent_id, ${siblingOrder}`
    ).all(...lists.map(workspace => workspace.id)) as Row[]
    const children = new Map<string, Row[]>()
    for (const row of rows) {
      const parent = text(row.parent_id)
      const siblings = children.get(parent)
      if (siblings) siblings.push(row)
      else children.set(parent, [row])
    }
    return lists.map(({ id: workspaceId, name, rootNodeId }) => {
      const items: InboxPlanningGroup["items"] = []
      const stack = (children.get(rootNodeId) ?? []).map(row => ({ row, depth: 0 })).reverse()
      while (stack.length) {
        const { row, depth } = stack.pop()!
        const id = text(row.id)
        items.push({ id, title: text(row.title), dueDate: nullableText(row.due_date), done: Boolean(number(row.done)), depth })
        const nested = children.get(id) ?? []
        for (let i = nested.length - 1; i >= 0; i--) stack.push({ row: nested[i], depth: depth + 1 })
      }
      return { workspaceId, name, items }
    })
  }

  listDueReminderNodes(cutoff: string): OutlineNode[] {
    const date = normalizeDueDate(cutoff);
    if (!date) throw new ValidationError("A reminder cutoff date is required.");
    return this.db.prepare(
      `SELECT nodes.* FROM nodes
       JOIN workspaces ON workspaces.id = nodes.workspace_id
       WHERE nodes.deleted_at IS NULL AND nodes.done = 0
         AND nodes.workspace_id IN (${systemWorkspaceIdParameters})
         AND nodes.id != workspaces.root_node_id
         AND nodes.due_date IS NOT NULL AND nodes.due_date <= ?
       ORDER BY nodes.due_date ASC, nodes.position ASC, nodes.title ASC, nodes.id ASC`
    ).all(...systemWorkspaceIds, date).map(rowToNode);
  }

  listRecycleBin(): RecycleBinEntry[] {
    const rows = this.db
      .prepare(
        `SELECT nodes.* FROM nodes
         JOIN nodes AS parent ON parent.id = nodes.parent_id
         JOIN workspaces ON workspaces.id = nodes.workspace_id
         WHERE nodes.deleted_at IS NOT NULL
           AND (parent.deleted_at IS NULL OR parent.workspace_id <> nodes.workspace_id)
           AND nodes.id != workspaces.root_node_id
         ORDER BY nodes.deleted_at DESC, nodes.updated_at DESC`
      )
      .all() as Row[];

    return rows.map(row => {
      const node = rowToNode(row);
      const completedAt = text(row.deleted_at);
      const subtree = (this.db
        .prepare(
          `WITH RECURSIVE subtree(id) AS (
            SELECT id FROM nodes WHERE id = ? AND deleted_at = ?
            UNION ALL
            SELECT nodes.id FROM nodes JOIN subtree ON nodes.parent_id = subtree.id
            WHERE nodes.deleted_at = ? AND nodes.workspace_id = ?
          )
          SELECT nodes.* FROM nodes JOIN subtree ON subtree.id = nodes.id
          ORDER BY nodes.position ASC, nodes.created_at ASC`
        )
        .all(node.id, completedAt, completedAt, node.workspaceId) as Row[]).map(rowToNode);
      const childrenByParent = new Map<string, OutlineNode[]>();
      for (const child of subtree) {
        if (!child.parentId || child.id === node.id) continue;
        const children = childrenByParent.get(child.parentId) ?? [];
        children.push(child);
        childrenByParent.set(child.parentId, children);
      }
      const descendants: OutlineNode[] = [];
      const appendChildren = (parentId: string) => {
        for (const child of childrenByParent.get(parentId) ?? []) {
          descendants.push(child);
          appendChildren(child.id);
        }
      };
      appendChildren(node.id);
      return {
        node,
        descendants,
        workspace: this.getWorkspace(node.workspaceId),
        completedAt
      };
    });
  }

  emptyRecycleBin(): { deletedCount: number } {
    return this.transaction(() => {
      // Reject inconsistent trees rather than cascading into active outlines.
      const protectedNode = this.db.prepare(`
        SELECT nodes.id FROM nodes
        LEFT JOIN nodes AS parent ON parent.id = nodes.parent_id
        WHERE (nodes.deleted_at IS NULL AND parent.deleted_at IS NOT NULL)
          OR (nodes.deleted_at IS NOT NULL AND nodes.id IN (SELECT root_node_id FROM workspaces))
        LIMIT 1
      `).get();
      if (protectedNode) throw new ValidationError("Cannot empty Recycle Bin: an active outline or workspace root would be deleted.");

      const row = this.db.prepare("SELECT COUNT(*) AS count FROM nodes WHERE deleted_at IS NOT NULL").get() as Row;
      const deletedCount = Number(row.count);
      if (!deletedCount) return { deletedCount: 0 };
      if (this.tracksDeletions()) {
        this.db.prepare(`INSERT INTO sync_deletions (object_type, object_id, created_at, removed_at, device_id, source)
          SELECT 'nodes', id, created_at, ?, 'server', 'server' FROM nodes WHERE deleted_at IS NOT NULL`).run(timestamp())
      }
      // History snapshots must not resurrect permanently removed content.
      this.db.exec(`
        DELETE FROM outline_history WHERE workspace_id IN (
          SELECT DISTINCT workspace_id FROM nodes WHERE deleted_at IS NOT NULL
        );
        DELETE FROM nodes WHERE deleted_at IS NOT NULL;
      `);
      return { deletedCount };
    });
  }

  restoreNode(id: string): OutlineTreeNode {
    const row = this.db
      .prepare("SELECT * FROM nodes WHERE id = ? AND deleted_at IS NOT NULL")
      .get(id) as Row | undefined;
    if (!row) throw new ValidationError("Node is not deleted.");

    const node = rowToNode(row);
    const workspace = this.getWorkspace(node.workspaceId);
    if (workspace.rootNodeId === id) throw new ValidationError("Workspace root nodes cannot be restored.");
    if (!node.parentId) throw new ValidationError("Deleted node parent is missing.");

    const parent = this.db
      .prepare("SELECT * FROM nodes WHERE id = ?")
      .get(node.parentId) as Row | undefined;
    if (!parent || (parent.workspace_id === node.workspaceId && parent.deleted_at !== null)) {
      throw new ValidationError("Deleted node parent is not active.");
    }
    const parentId = text(parent.workspace_id) === node.workspaceId ? node.parentId : workspace.rootNodeId;

    const now = timestamp();
    return this.recordOutlineMutation(node.workspaceId, "Restore outline", null, () => {
      const siblings = this.listSiblingPositions(parentId);
      const priorSlot = parentId === node.parentId ? siblings.findIndex(sibling => sibling.position >= node.position) : -1;
      siblings.splice(priorSlot === -1 ? siblings.length : priorSlot, 0, node);
      this.writeSiblingPositions(parentId, siblings, now);

      this.db
        .prepare(
          `WITH RECURSIVE subtree(id) AS (
            SELECT id FROM nodes WHERE id = ?
            UNION
            SELECT nodes.id FROM nodes JOIN subtree ON nodes.parent_id = subtree.id
            WHERE nodes.deleted_at = ? AND nodes.workspace_id = ?
          )
          UPDATE nodes SET deleted_at = NULL, updated_at = ? WHERE id IN (SELECT id FROM subtree)`
        )
        .run(id, text(row.deleted_at), node.workspaceId, now);
      return this.getTree(id);
    });
  }

  searchNodes(query: string, workspaceId?: string, limit = 25): OutlineNode[] {
    const like = `%${query.trim()}%`;
    if (!query.trim()) return [];

    const params: SqlValue[] = [like, like, like];
    let workspaceClause = "";
    if (workspaceId) {
      workspaceClause = "AND workspace_id = ?";
      params.push(workspaceId);
    }
    params.push(limit);

    return this.db
      .prepare(
        `SELECT * FROM nodes
         WHERE deleted_at IS NULL
           AND parent_id IS NOT NULL
           AND (title LIKE ? OR body LIKE ? OR knowledge LIKE ?)
           ${workspaceClause}
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(...params)
      .map(rowToNode);
  }

  getTree(rootId: string): OutlineTreeNode {
    const root = this.getNode(rootId);
    const nodes = (this.db
      .prepare(
        `SELECT * FROM nodes
         WHERE workspace_id = ? AND deleted_at IS NULL
         ORDER BY parent_id ASC, ${siblingOrder}`
      )
      .all(root.workspaceId) as Row[]).map(rowToNode);
    const nodeIds = new Set(nodes.map(node => node.id));
    const tagsByNode = new Map<string, Tag[]>();
    const fieldValuesByNode = new Map<string, FieldValue[]>();

    for (const row of this.db
      .prepare(
        `SELECT node_tags.node_id, tags.* FROM node_tags
         JOIN tags ON node_tags.tag_id = tags.id
         WHERE tags.workspace_id = ?
         ORDER BY tags.name ASC`
      )
      .all(root.workspaceId) as Row[]) {
      const nodeId = text(row.node_id);
      if (!nodeIds.has(nodeId)) continue;
      const tags = tagsByNode.get(nodeId) ?? [];
      tags.push(rowToTag(row));
      tagsByNode.set(nodeId, tags);
    }

    for (const row of this.db
      .prepare(
        `SELECT field_values.* FROM field_values
         JOIN field_definitions ON field_values.field_id = field_definitions.id
         WHERE field_definitions.workspace_id = ?
         ORDER BY field_values.field_id ASC`
      )
      .all(root.workspaceId) as Row[]) {
      const nodeId = text(row.node_id);
      if (!nodeIds.has(nodeId)) continue;
      const fieldValues = fieldValuesByNode.get(nodeId) ?? [];
      fieldValues.push(rowToFieldValue(row));
      fieldValuesByNode.set(nodeId, fieldValues);
    }

    const treeNodes = new Map<string, OutlineTreeNode>();
    for (const node of nodes) {
      treeNodes.set(node.id, {
        ...node,
        tags: tagsByNode.get(node.id) ?? [],
        fieldValues: fieldValuesByNode.get(node.id) ?? [],
        children: []
      });
    }

    for (const node of nodes) {
      if (!node.parentId) continue;
      const parent = treeNodes.get(node.parentId);
      const child = treeNodes.get(node.id);
      if (parent && child) parent.children.push(child);
    }

    const tree = treeNodes.get(rootId);
    if (!tree) throw new NotFoundError(`Node not found: ${rootId}`);
    return tree;
  }

  getOutlineHistoryState(workspaceId: string): OutlineHistoryState {
    this.getWorkspace(workspaceId);
    const undo = this.db
      .prepare(
        "SELECT label FROM outline_history WHERE workspace_id = ? AND undone = 0 ORDER BY seq DESC LIMIT 1"
      )
      .get(workspaceId) as Row | undefined;
    const redo = this.db
      .prepare(
        "SELECT label FROM outline_history WHERE workspace_id = ? AND undone = 1 ORDER BY seq ASC LIMIT 1"
      )
      .get(workspaceId) as Row | undefined;
    return {
      canUndo: Boolean(undo),
      canRedo: Boolean(redo),
      undoLabel: undo ? text(undo.label) : null,
      redoLabel: redo ? text(redo.label) : null
    };
  }

  undoOutline(workspaceId: string): OutlineHistoryResult {
    return this.replayOutlineHistory(workspaceId, "undo");
  }

  redoOutline(workspaceId: string): OutlineHistoryResult {
    return this.replayOutlineHistory(workspaceId, "redo");
  }

  listTags(workspaceId: string): Tag[] {
    return this.db
      .prepare("SELECT * FROM tags WHERE workspace_id = ? ORDER BY name ASC")
      .all(workspaceId)
      .map(rowToTag);
  }

  listNodesByTagName(tagName: string): TaggedNodeResult[] {
    const normalized = tagName.trim().replace(/^#/, "");
    if (!normalized) throw new ValidationError("Tag name is required.");

    const rows = this.db
      .prepare(
        `SELECT
           nodes.*,
           tags.id AS matched_tag_id,
           tags.workspace_id AS matched_tag_workspace_id,
           tags.name AS matched_tag_name,
           tags.color AS matched_tag_color,
           tags.created_at AS matched_tag_created_at,
           workspaces.id AS result_workspace_id,
           workspaces.name AS result_workspace_name,
           workspaces.icon AS result_workspace_icon,
           workspaces.folder_id AS result_workspace_folder_id,
           workspaces.parent_workspace_id AS result_workspace_parent_workspace_id,
           workspaces.position AS result_workspace_position,
           workspaces.root_node_id AS result_workspace_root_node_id,
           workspaces.created_at AS result_workspace_created_at,
           workspaces.updated_at AS result_workspace_updated_at
         FROM tags
         JOIN node_tags ON node_tags.tag_id = tags.id
         JOIN nodes ON nodes.id = node_tags.node_id
         JOIN workspaces ON workspaces.id = nodes.workspace_id
         WHERE tags.name = ?
           AND nodes.deleted_at IS NULL
           AND nodes.parent_id IS NOT NULL
         ORDER BY workspaces.created_at ASC, nodes.updated_at DESC`
      )
      .all(normalized) as Row[];

    return this.mapTaggedNodeRows(rows, normalized);
  }

  listAllTags(): Tag[] {
    return this.db.prepare("SELECT * FROM tags ORDER BY name COLLATE NOCASE ASC, name ASC, created_at ASC").all().map(rowToTag);
  }

  renameTagGroup(tagName: string, nextName: string): { renamed: string; name: string } {
    if (typeof tagName !== "string" || typeof nextName !== "string") throw new ValidationError("Tag name is required.");
    const previous = tagName.trim().replace(/^#/, "");
    const name = nextName.trim().replace(/^#/, "");
    if (!previous || !name) throw new ValidationError("Tag name is required.");
    return this.transaction(() => {
      const tags = this.listAllTags().filter(tag => tag.name === previous);
      if (!tags.length) throw new NotFoundError(`Tag not found: ${previous}`);
      for (const tag of tags) this.updateTag(tag.id, { name });
      return { renamed: previous, name };
    });
  }

  deleteTagGroup(tagName: string): { deleted: string } {
    if (typeof tagName !== "string") throw new ValidationError("Tag name is required.");
    const name = tagName.trim().replace(/^#/, "");
    if (!name) throw new ValidationError("Tag name is required.");
    return this.transaction(() => {
      if (!this.db.prepare("SELECT id FROM tags WHERE name = ?").get(name)) throw new NotFoundError(`Tag not found: ${name}`);
      this.db.prepare("DELETE FROM tags WHERE name = ?").run(name);
      return { deleted: name };
    });
  }

  listTaggedNodeGroups(includeUnused = false): TaggedNodeGroup[] {
    const rows = this.db
      .prepare(
        `SELECT
           nodes.*,
           tags.id AS matched_tag_id,
           tags.workspace_id AS matched_tag_workspace_id,
           tags.name AS matched_tag_name,
           tags.color AS matched_tag_color,
           tags.created_at AS matched_tag_created_at,
           workspaces.id AS result_workspace_id,
           workspaces.name AS result_workspace_name,
           workspaces.icon AS result_workspace_icon,
           workspaces.folder_id AS result_workspace_folder_id,
           workspaces.parent_workspace_id AS result_workspace_parent_workspace_id,
           workspaces.position AS result_workspace_position,
           workspaces.root_node_id AS result_workspace_root_node_id,
           workspaces.created_at AS result_workspace_created_at,
           workspaces.updated_at AS result_workspace_updated_at
         FROM tags
         JOIN node_tags ON node_tags.tag_id = tags.id
         JOIN nodes ON nodes.id = node_tags.node_id
         JOIN workspaces ON workspaces.id = nodes.workspace_id
         WHERE nodes.deleted_at IS NULL
           AND nodes.parent_id IS NOT NULL
         ORDER BY tags.name COLLATE NOCASE ASC, tags.name ASC, nodes.updated_at DESC, nodes.created_at ASC`
      )
      .all() as Row[];
    const results = this.mapTaggedNodeRows(rows);
    const groupsByName = new Map<string, TaggedNodeGroup>();

    if (includeUnused) {
      for (const tag of this.listAllTags()) {
        if (!groupsByName.has(tag.name)) groupsByName.set(tag.name, { name: tag.name, color: resolveTagColor(tag), results: [] });
      }
    }

    rows.forEach((row, index) => {
      const matchedTag = rowToMatchedTag(row);
      const existing = groupsByName.get(matchedTag.name);
      if (existing) {
        existing.results.push(results[index]);
        return;
      }
      groupsByName.set(matchedTag.name, {
        name: matchedTag.name,
        color: resolveTagColor(matchedTag),
        results: [results[index]]
      });
    });

    const groups = [...groupsByName.values()];
    for (const group of groups) group.results.sort(compareTaggedNodeResults);
    return groups;
  }

  private mapTaggedNodeRows(rows: Row[], matchedName?: string): TaggedNodeResult[] {
    if (rows.length === 0) return [];

    const workspaceIds = [...new Set(rows.map(row => text(row.workspace_id)))];
    const placeholders = workspaceIds.map(() => "?").join(", ");
    const nodesById = new Map<string, OutlineNode>();
    for (const nodeRow of this.db
      .prepare(
        `SELECT * FROM nodes
         WHERE deleted_at IS NULL AND workspace_id IN (${placeholders})`
      )
      .all(...workspaceIds) as Row[]) {
      const node = rowToNode(nodeRow);
      nodesById.set(node.id, node);
    }

    const tagsByNode = new Map<string, Tag[]>();
    for (const row of this.db
      .prepare(
        `SELECT node_tags.node_id, tags.* FROM node_tags
         JOIN tags ON node_tags.tag_id = tags.id
         JOIN nodes ON nodes.id = node_tags.node_id
         WHERE nodes.deleted_at IS NULL
           AND nodes.parent_id IS NOT NULL
           AND (
             ? IS NULL OR EXISTS (
               SELECT 1 FROM node_tags AS matching_node_tags
               JOIN tags AS matching_tags ON matching_tags.id = matching_node_tags.tag_id
               WHERE matching_node_tags.node_id = nodes.id AND matching_tags.name = ?
             )
           )
         ORDER BY tags.name ASC`
      )
      .all(matchedName ?? null, matchedName ?? null) as Row[]) {
      const nodeId = text(row.node_id);
      const tags = tagsByNode.get(nodeId) ?? [];
      tags.push(rowToTag(row));
      tagsByNode.set(nodeId, tags);
    }

    return rows.map(row => {
      const node = rowToNode(row);
      const workspace = rowToResultWorkspace(row);
      return {
        node,
        tags: tagsByNode.get(node.id) ?? [rowToMatchedTag(row)],
        workspace,
        path: buildTaggedNodePath(node, workspace.rootNodeId, nodesById)
      };
    });
  }

  createTag(workspaceId: string, name: string, color?: string): Tag {
    this.getWorkspace(workspaceId);
    const normalized = name.trim().replace(/^#/, "");
    if (!normalized) throw new ValidationError("Tag name is required.");
    const existing = this.db
      .prepare("SELECT * FROM tags WHERE workspace_id = ? AND name = ?")
      .get(workspaceId, normalized) as Row | undefined;
    if (existing) return rowToTag(existing);

    const id = randomUUID();
    const now = timestamp();
    const tagColor = color ?? tagColorForName(normalized);
    this.db
      .prepare("INSERT INTO tags (id, workspace_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, workspaceId, normalized, tagColor, now);
    return rowToTag(this.db.prepare("SELECT * FROM tags WHERE id = ?").get(id) as Row);
  }

  getTag(id: string): Tag {
    const row = this.db.prepare("SELECT * FROM tags WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new NotFoundError(`Tag not found: ${id}`);
    return rowToTag(row);
  }

  updateTag(id: string, input: { name?: string; color?: string }): Tag {
    const tag = this.getTag(id);
    const name = input.name?.trim().replace(/^#/, "");
    if (!name) throw new ValidationError("Tag name is required.");
    const duplicate = this.db
      .prepare("SELECT id FROM tags WHERE workspace_id = ? AND name = ? AND id != ?")
      .get(tag.workspaceId, name, id) as Row | undefined;
    if (duplicate) throw new ValidationError(`Tag already exists: ${name}`);

    this.db
      .prepare("UPDATE tags SET name = ?, color = ? WHERE id = ?")
      .run(name, input.color ?? tag.color, id);
    return this.getTag(id);
  }

  deleteTag(id: string): { deleted: string } {
    this.getTag(id);
    this.db.prepare("DELETE FROM tags WHERE id = ?").run(id);
    return { deleted: id };
  }

  setNodeTag(nodeId: string, tagName: string): Tag {
    const node = this.getNode(nodeId);
    const tag = this.createTag(node.workspaceId, tagName);
    this.db.prepare("INSERT OR IGNORE INTO node_tags (node_id, tag_id) VALUES (?, ?)").run(nodeId, tag.id);
    return tag;
  }

  removeNodeTag(nodeId: string, tagId: string): void {
    this.db.prepare("DELETE FROM node_tags WHERE node_id = ? AND tag_id = ?").run(nodeId, tagId);
  }

  listNodeTags(nodeId: string): Tag[] {
    return this.db
      .prepare(
        `SELECT tags.* FROM tags
         JOIN node_tags ON node_tags.tag_id = tags.id
         WHERE node_tags.node_id = ?
         ORDER BY tags.name ASC`
      )
      .all(nodeId)
      .map(rowToTag);
  }

  listFieldDefinitions(workspaceId: string): FieldDefinition[] {
    return this.db
      .prepare("SELECT * FROM field_definitions WHERE workspace_id = ? ORDER BY name ASC")
      .all(workspaceId)
      .map(rowToFieldDefinition);
  }

  createFieldDefinition(input: {
    workspaceId: string;
    tagId: string;
    name: string;
    type: FieldType;
    options?: string | null;
  }): FieldDefinition {
    this.getWorkspace(input.workspaceId);
    if (this.getTag(input.tagId).workspaceId !== input.workspaceId) throw new ValidationError("Tag must belong to the selected workspace.");
    const id = randomUUID();
    const now = timestamp();
    this.db
      .prepare(
        `INSERT INTO field_definitions
          (id, workspace_id, tag_id, name, type, options, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.workspaceId, input.tagId, input.name, input.type, input.options ?? null, now);
    return rowToFieldDefinition(this.db.prepare("SELECT * FROM field_definitions WHERE id = ?").get(id) as Row);
  }

  setFieldValue(nodeId: string, fieldId: string, value: string): FieldValue {
    const node = this.getNode(nodeId);
    const field = this.db.prepare("SELECT workspace_id FROM field_definitions WHERE id = ?").get(fieldId) as Row | undefined;
    if (!field) throw new NotFoundError(`Field not found: ${fieldId}`);
    if (field.workspace_id !== node.workspaceId) throw new ValidationError("Field must belong to the node workspace.");
    const now = timestamp();
    this.db
      .prepare(
        `INSERT INTO field_values (node_id, field_id, value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(node_id, field_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(nodeId, fieldId, value, now);
    return rowToFieldValue(
      this.db
        .prepare("SELECT * FROM field_values WHERE node_id = ? AND field_id = ?")
        .get(nodeId, fieldId) as Row
    );
  }

  listFieldValues(nodeId: string): FieldValue[] {
    return this.db
      .prepare("SELECT * FROM field_values WHERE node_id = ? ORDER BY field_id ASC")
      .all(nodeId)
      .map(rowToFieldValue);
  }

  private migrateNodeMetadata(
    nodeIds: string[],
    sourceWorkspace: Workspace,
    targetWorkspace: Workspace,
    now: string
  ): void {
    if (nodeIds.length === 0) return;

    const placeholders = nodeIds.map(() => "?").join(", ");
    const nodeTagRows = this.db
      .prepare(
        `SELECT node_tags.node_id, tags.* FROM node_tags
         JOIN tags ON tags.id = node_tags.tag_id
         WHERE node_tags.node_id IN (${placeholders})`
      )
      .all(...nodeIds) as Row[];
    const fieldValueRows = this.db
      .prepare(
        `SELECT field_values.*, field_definitions.tag_id AS source_tag_id
         FROM field_values
         JOIN field_definitions ON field_definitions.id = field_values.field_id
         WHERE field_values.node_id IN (${placeholders})`
      )
      .all(...nodeIds) as Row[];

    const sourceTagRows = new Map<string, Row>();
    for (const row of nodeTagRows) sourceTagRows.set(text(row.id), row);
    for (const row of fieldValueRows) {
      const tagId = text(row.source_tag_id);
      if (sourceTagRows.has(tagId)) continue;
      const tagRow = this.db.prepare("SELECT * FROM tags WHERE id = ?").get(tagId) as Row | undefined;
      if (tagRow) sourceTagRows.set(tagId, tagRow);
    }

    const targetTagIds = new Map<string, string>();
    for (const [sourceTagId, row] of sourceTagRows) {
      const name = text(row.name);
      const existing = this.db
        .prepare("SELECT id FROM tags WHERE workspace_id = ? AND name = ?")
        .get(targetWorkspace.id, name) as Row | undefined;
      const targetTagId = existing ? text(existing.id) : randomUUID();
      if (!existing) {
        this.db
          .prepare("INSERT INTO tags (id, workspace_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(targetTagId, targetWorkspace.id, name, text(row.color), now);
      }
      targetTagIds.set(sourceTagId, targetTagId);
    }

    const sourceTagIds = [...sourceTagRows.keys()];
    const fieldRows = sourceTagIds.length === 0
      ? []
      : this.db
          .prepare(`SELECT * FROM field_definitions WHERE tag_id IN (${sourceTagIds.map(() => "?").join(", ")})`)
          .all(...sourceTagIds) as Row[];
    const targetFieldIds = new Map<string, string>();
    for (const row of fieldRows) {
      const targetTagId = targetTagIds.get(text(row.tag_id));
      if (!targetTagId) continue;

      const type = text(row.type);
      const options = nullableText(row.options);
      const originalName = text(row.name);
      let targetName = originalName;
      let suffix = 2;
      let existing = this.db
        .prepare("SELECT * FROM field_definitions WHERE tag_id = ? AND name = ?")
        .get(targetTagId, targetName) as Row | undefined;
      while (existing && (text(existing.type) !== type || nullableText(existing.options) !== options)) {
        targetName = `${originalName} (${sourceWorkspace.name}${suffix === 2 ? "" : ` ${suffix}`})`;
        suffix += 1;
        existing = this.db
          .prepare("SELECT * FROM field_definitions WHERE tag_id = ? AND name = ?")
          .get(targetTagId, targetName) as Row | undefined;
      }

      const targetFieldId = existing ? text(existing.id) : randomUUID();
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO field_definitions
              (id, workspace_id, tag_id, name, type, options, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(targetFieldId, targetWorkspace.id, targetTagId, targetName, type, options, now);
      }
      targetFieldIds.set(text(row.id), targetFieldId);
    }

    for (const row of nodeTagRows) {
      const targetTagId = targetTagIds.get(text(row.id));
      if (!targetTagId) continue;
      this.db
        .prepare("INSERT OR IGNORE INTO node_tags (node_id, tag_id) VALUES (?, ?)")
        .run(text(row.node_id), targetTagId);
      this.db
        .prepare("DELETE FROM node_tags WHERE node_id = ? AND tag_id = ?")
        .run(text(row.node_id), text(row.id));
    }

    for (const row of fieldValueRows) {
      const targetFieldId = targetFieldIds.get(text(row.field_id));
      if (!targetFieldId) continue;
      this.db
        .prepare("INSERT INTO field_values (node_id, field_id, value, updated_at) VALUES (?, ?, ?, ?)")
        .run(text(row.node_id), targetFieldId, text(row.value), now);
      this.db
        .prepare("DELETE FROM field_values WHERE node_id = ? AND field_id = ?")
        .run(text(row.node_id), text(row.field_id));
    }
  }

  private recordOutlineMutation<T>(
    workspaceId: string,
    label: string,
    coalesceKey: string | null,
    mutation: () => T,
    affectedNodeId?: string
  ): T {
    if (this.outlineHistorySuppressionDepth > 0) return mutation();

    return this.transaction(() => {
      const beforeNodes = this.captureOutlineSnapshot(workspaceId, affectedNodeId);
      const result = mutation();
      const afterNodes = this.captureOutlineSnapshot(workspaceId, affectedNodeId);
      let [beforeDelta, afterDelta] = outlineHistoryDelta(beforeNodes, afterNodes);
      if (Object.keys(afterDelta.nodes).length === 0) return result;

      const now = timestamp();
      this.db.prepare("DELETE FROM outline_history WHERE workspace_id = ? AND undone = 1").run(workspaceId);
      const previous = coalesceKey
        ? this.db
            .prepare(
              `SELECT seq, updated_at, before_snapshot, after_snapshot FROM outline_history
               WHERE workspace_id = ? AND undone = 0 AND coalesce_key = ?
               ORDER BY seq DESC LIMIT 1`
            )
            .get(workspaceId, coalesceKey) as Row | undefined
        : undefined;
      const latest = this.db
        .prepare("SELECT seq FROM outline_history WHERE workspace_id = ? AND undone = 0 ORDER BY seq DESC LIMIT 1")
        .get(workspaceId) as Row | undefined;
      const previousBefore = previous ? JSON.parse(text(previous.before_snapshot)) as OutlineNodeSnapshot[] | OutlineHistoryDelta : undefined;
      const previousAfter = previous ? JSON.parse(text(previous.after_snapshot)) as OutlineNodeSnapshot[] | OutlineHistoryDelta : undefined;
      const canCoalesce = previous && latest && previousBefore && !Array.isArray(previousBefore) &&
        previousAfter && !Array.isArray(previousAfter) && number(previous.seq) === number(latest.seq) &&
        Date.now() - Date.parse(text(previous.updated_at)) <= outlineHistoryCoalesceWindowMs;

      if (canCoalesce) {
        beforeDelta = mergeHistoryDeltas(beforeDelta, previousBefore);
        afterDelta = mergeHistoryDeltas(previousAfter, afterDelta);
        this.db
          .prepare("UPDATE outline_history SET label = ?, before_snapshot = ?, after_snapshot = ?, updated_at = ? WHERE seq = ?")
          .run(label, JSON.stringify(beforeDelta), JSON.stringify(afterDelta), now, number(previous.seq));
      } else {
        this.db
          .prepare(
            `INSERT INTO outline_history
              (id, workspace_id, label, before_snapshot, after_snapshot, coalesce_key, undone, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
          )
          .run(randomUUID(), workspaceId, label, JSON.stringify(beforeDelta), JSON.stringify(afterDelta), coalesceKey, now, now);
      }

      this.db
        .prepare(
          `DELETE FROM outline_history
           WHERE workspace_id = ? AND seq IN (
             SELECT seq FROM outline_history WHERE workspace_id = ? ORDER BY seq DESC LIMIT -1 OFFSET ?
           )`
        )
        .run(workspaceId, workspaceId, outlineHistoryLimit);
      // Keep a contiguous suffix so undo cannot skip a mutation whose history was
      // discarded. An individual entry exceeding the budget clears older history.
      let retainedBytes = 0;
      for (const row of this.db.prepare(
        `SELECT seq, LENGTH(CAST(before_snapshot AS BLOB)) + LENGTH(CAST(after_snapshot AS BLOB)) AS bytes
         FROM outline_history WHERE workspace_id = ? ORDER BY seq DESC`
      ).all(workspaceId)) {
        retainedBytes += number(row.bytes);
        if (retainedBytes > outlineHistoryByteLimit) {
          this.db.prepare("DELETE FROM outline_history WHERE workspace_id = ? AND seq <= ?")
            .run(workspaceId, number(row.seq));
          break;
        }
      }
      return result;
    });
  }

  private replayOutlineHistory(workspaceId: string, direction: "undo" | "redo"): OutlineHistoryResult {
    const workspace = this.getWorkspace(workspaceId);
    return this.transaction(() => {
      const entry = this.db
        .prepare(
          direction === "undo"
            ? "SELECT * FROM outline_history WHERE workspace_id = ? AND undone = 0 ORDER BY seq DESC LIMIT 1"
            : "SELECT * FROM outline_history WHERE workspace_id = ? AND undone = 1 ORDER BY seq ASC LIMIT 1"
        )
        .get(workspaceId) as Row | undefined;
      if (!entry) {
        return {
          tree: this.getTree(workspace.rootNodeId),
          history: this.getOutlineHistoryState(workspaceId)
        };
      }

      const snapshot = JSON.parse(
        text(direction === "undo" ? entry.before_snapshot : entry.after_snapshot)
      ) as OutlineNodeSnapshot[] | OutlineHistoryDelta;
      this.withoutOutlineHistory(() => {
        if (Array.isArray(snapshot)) this.applyOutlineSnapshot(workspaceId, snapshot);
        else this.applyOutlineDelta(workspaceId, snapshot);
      });
      // Restored history is portable; a malformed or stale undo must not
      // produce an unreachable node, invalid root, or cross-workspace relation.
      validateTrees(syncSnapshot(this.db));
      if (this.db.prepare("PRAGMA foreign_key_check").all().length) throw new ValidationError("Invalid outline history relation.");
      this.db
        .prepare("UPDATE outline_history SET undone = ?, updated_at = ? WHERE seq = ?")
        .run(direction === "undo" ? 1 : 0, timestamp(), number(entry.seq));
      return {
        tree: this.getTree(workspace.rootNodeId),
        history: this.getOutlineHistoryState(workspaceId)
      };
    });
  }

  private captureOutlineSnapshot(workspaceId: string, affectedNodeId?: string): OutlineNodeSnapshot[] {
    // Field edits and dense tail appends affect only one row. Otherwise snapshot the
    // workspace so undo captures every changed sibling and descendant.
    return (this.db
      .prepare(affectedNodeId === undefined
        ? "SELECT * FROM nodes WHERE workspace_id = ? ORDER BY created_at ASC, id ASC"
        : "SELECT * FROM nodes WHERE workspace_id = ? AND id = ?")
      .all(...(affectedNodeId === undefined ? [workspaceId] : [workspaceId, affectedNodeId])) as Row[]).map(row => ({
      id: text(row.id),
      parentId: nullableText(row.parent_id),
      position: number(row.position),
      title: text(row.title),
      body: text(row.body),
      knowledge: nullableText(row.knowledge),
      dueDate: nullableText(row.due_date),
      done: Boolean(number(row.done)),
      collapsed: Boolean(number(row.collapsed)),
      deletedAt: nullableText(row.deleted_at),
      createdAt: text(row.created_at),
      updatedAt: text(row.updated_at)
    }));
  }

  private applyOutlineDelta(workspaceId: string, delta: OutlineHistoryDelta): void {
    const columns: Record<keyof OutlineNodeSnapshot, string> = {
      id: "id", parentId: "parent_id", position: "position", title: "title", body: "body", knowledge: "knowledge",
      dueDate: "due_date", done: "done", collapsed: "collapsed", deletedAt: "deleted_at",
      createdAt: "created_at", updatedAt: "updated_at"
    };
    for (const [id, node] of Object.entries(delta.nodes)) {
      if (node === null) {
        const now = timestamp();
        this.db.prepare("UPDATE nodes SET deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE id = ? AND workspace_id = ?")
          .run(now, now, id, workspaceId);
        continue;
      }
      const keys = (Object.keys(node) as (keyof OutlineNodeSnapshot)[]).filter(key => key !== "id" && columns[key]);
      if (keys.length === 0) continue;
      const values = keys.map(key => typeof node[key] === "boolean" ? (node[key] ? 1 : 0) : node[key] ?? null);
      this.db.prepare(`UPDATE nodes SET ${keys.map(key => `${columns[key]} = ?`).join(", ")} WHERE id = ? AND workspace_id = ?`)
        .run(...values, id, workspaceId);
    }
  }

  private applyOutlineSnapshot(workspaceId: string, snapshot: OutlineNodeSnapshot[]): void {
    const snapshotIds = new Set(snapshot.map(node => node.id));
    const currentIds = (this.db
      .prepare("SELECT id FROM nodes WHERE workspace_id = ?")
      .all(workspaceId) as Row[]).map(row => text(row.id));
    const update = this.db.prepare(
      `UPDATE nodes SET
        parent_id = ?, position = ?, title = ?, body = ?, due_date = ?, done = ?, collapsed = ?,
        deleted_at = ?, created_at = ?, updated_at = ?
       WHERE id = ? AND workspace_id = ?`
    );

    for (const node of snapshot) {
      update.run(
        node.parentId,
        node.position,
        node.title,
        node.body,
        node.dueDate,
        node.done ? 1 : 0,
        node.collapsed ? 1 : 0,
        node.deletedAt,
        node.createdAt,
        node.updatedAt,
        node.id,
        workspaceId
      );
    }

    const markDeleted = this.db.prepare(
      "UPDATE nodes SET deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE id = ? AND workspace_id = ?"
    );
    const now = timestamp();
    for (const id of currentIds) {
      if (!snapshotIds.has(id)) markDeleted.run(now, now, id, workspaceId);
    }
  }

  private withoutOutlineHistory<T>(fn: () => T): T {
    this.outlineHistorySuppressionDepth += 1;
    try {
      return fn();
    } finally {
      this.outlineHistorySuppressionDepth -= 1;
    }
  }

  private isDescendant(candidateId: string, ancestorId: string): boolean {
    let current: OutlineNode | null = this.getNode(candidateId);
    while (current.parentId) {
      if (current.parentId === ancestorId) return true;
      current = this.getNode(current.parentId);
    }
    return false;
  }

  private normalizeWorkspaceFolderId(folderId?: string | null): string | null {
    if (!folderId) return null;
    return this.getWorkspaceFolder(folderId).id;
  }

  private normalizeWorkspaceParentId(parentWorkspaceId?: string | null, workspaceId?: string): string | null {
    if (!parentWorkspaceId) return null;
    const parent = this.getWorkspace(parentWorkspaceId);
    if (parent.id === workspaceId) throw new ValidationError("Workspace cannot be its own parent.");
    if (workspaceId && this.isWorkspaceDescendant(parent.id, workspaceId)) {
      throw new ValidationError("Workspace cannot be moved into its descendant.");
    }
    return parent.id;
  }

  private isWorkspaceDescendant(candidateId: string, ancestorId: string): boolean {
    let current = this.getWorkspace(candidateId);
    while (current.parentWorkspaceId) {
      if (current.parentWorkspaceId === ancestorId) return true;
      current = this.getWorkspace(current.parentWorkspaceId);
    }
    return false;
  }

  private nextWorkspacePosition(folderId: string | null, parentWorkspaceId: string | null): number {
    return number(
      (this.db
        .prepare(`SELECT COALESCE(MAX(position) + 1, 0) AS next_position FROM workspaces WHERE folder_id IS ? AND parent_workspace_id IS ? AND id NOT IN (${systemWorkspaceIdParameters})`)
        .get(folderId, parentWorkspaceId, ...systemWorkspaceIds) as Row).next_position
    );
  }

  private findWorkspaceFolderByName(name: string): WorkspaceFolder | null {
    const row = this.db
      .prepare("SELECT * FROM workspace_folders WHERE name = ? ORDER BY position ASC, created_at ASC LIMIT 1")
      .get(name) as Row | undefined;
    return row ? rowToWorkspaceFolder(row) : null;
  }

  private transaction<T>(fn: () => T): T {
    if (this.transactionDepth > 0) return fn();

    this.transactionDepth = 1;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }
}

export class NotFoundError extends Error {
  statusCode = 404;
}

export class ValidationError extends Error {
  statusCode = 400;
}

function rowToWorkspace(row: Row): Workspace {
  return {
    id: text(row.id),
    name: text(row.name),
    icon: text(row.icon) || "folder-tree",
    folderId: nullableText(row.folder_id),
    parentWorkspaceId: nullableText(row.parent_workspace_id),
    position: number(row.position),
    rootNodeId: text(row.root_node_id),
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at)
  };
}

function rowToWorkspaceFolder(row: Row): WorkspaceFolder {
  return {
    id: text(row.id),
    name: text(row.name),
    position: number(row.position),
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at)
  };
}

function buildTaggedNodePath(
  node: OutlineNode,
  rootNodeId: string,
  nodesById: ReadonlyMap<string, OutlineNode>
): TaggedNodeResult["path"] {
  const reversed: TaggedNodeResult["path"] = [];
  const visited = new Set<string>();
  let current: OutlineNode | undefined = node;

  while (current && current.id !== rootNodeId && !visited.has(current.id)) {
    visited.add(current.id);
    reversed.push({ id: current.id, title: current.title, position: current.position });
    current = current.parentId ? nodesById.get(current.parentId) : undefined;
  }

  return reversed.reverse();
}

function compareTaggedNodeResults(left: TaggedNodeResult, right: TaggedNodeResult): number {
  if (left.workspace.id !== right.workspace.id) {
    if (left.workspace.position !== right.workspace.position) {
      return left.workspace.position - right.workspace.position;
    }
    const workspaceNameCompare = left.workspace.name.localeCompare(right.workspace.name);
    if (workspaceNameCompare !== 0) return workspaceNameCompare;
    return left.workspace.createdAt.localeCompare(right.workspace.createdAt);
  }

  const sharedLength = Math.min(left.path.length, right.path.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const positionCompare = left.path[index].position - right.path[index].position;
    if (positionCompare !== 0) return positionCompare;
    const idCompare = left.path[index].id.localeCompare(right.path[index].id);
    if (idCompare !== 0) return idCompare;
  }
  return left.path.length - right.path.length;
}

function rowToNode(row: Row): OutlineNode {
  return {
    id: text(row.id),
    workspaceId: text(row.workspace_id),
    parentId: nullableText(row.parent_id),
    position: number(row.position),
    title: text(row.title),
    body: text(row.body),
    knowledge: nullableText(row.knowledge),
    dueDate: nullableText(row.due_date),
    done: Boolean(number(row.done)),
    collapsed: Boolean(number(row.collapsed)),
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at)
  };
}

function normalizeKnowledge(value: string | null): string | null {
  if (value === null) return null
  if (typeof value !== "string" || !value.trim()) throw new ValidationError("A knowledge answer is required.")
  return value
}

function normalizeDueDate(value: string | null): string | null {
  if (value === null) return null;
  const parsed = typeof value === "string" ? Date.parse(`${value}T00:00:00Z`) : NaN;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(parsed) ||
      new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new ValidationError("Date must use the YYYY-MM-DD format.");
  }
  return value;
}

function outlineUpdateLabel(fields: string[]): string {
  if (fields.length !== 1) return "Edit outline";
  if (fields[0] === "title") return "Edit title";
  if (fields[0] === "knowledge") return "Edit knowledge"
  if (fields[0] === "body") return "Edit notes";
  if (fields[0] === "dueDate") return "Change date";
  if (fields[0] === "done") return "Toggle completion";
  if (fields[0] === "collapsed") return "Toggle outline";
  return "Edit outline";
}

function rowToTag(row: Row): Tag {
  return {
    id: text(row.id),
    workspaceId: text(row.workspace_id),
    name: text(row.name),
    color: text(row.color),
    createdAt: text(row.created_at)
  };
}

function rowToMatchedTag(row: Row): Tag {
  return {
    id: text(row.matched_tag_id),
    workspaceId: text(row.matched_tag_workspace_id),
    name: text(row.matched_tag_name),
    color: text(row.matched_tag_color),
    createdAt: text(row.matched_tag_created_at)
  };
}

function rowToResultWorkspace(row: Row): Workspace {
  return {
    id: text(row.result_workspace_id),
    name: text(row.result_workspace_name),
    icon: text(row.result_workspace_icon),
    folderId: nullableText(row.result_workspace_folder_id),
    parentWorkspaceId: nullableText(row.result_workspace_parent_workspace_id),
    position: number(row.result_workspace_position),
    rootNodeId: text(row.result_workspace_root_node_id),
    createdAt: text(row.result_workspace_created_at),
    updatedAt: text(row.result_workspace_updated_at)
  };
}

function rowToFieldDefinition(row: Row): FieldDefinition {
  return {
    id: text(row.id),
    workspaceId: text(row.workspace_id),
    tagId: text(row.tag_id),
    name: text(row.name),
    type: text(row.type) as FieldType,
    options: nullableText(row.options),
    createdAt: text(row.created_at)
  };
}

function rowToFieldValue(row: Row): FieldValue {
  return {
    nodeId: text(row.node_id),
    fieldId: text(row.field_id),
    value: text(row.value),
    updatedAt: text(row.updated_at)
  };
}

function timestamp(): string {
  return new Date().toISOString();
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value)) throw new ValidationError("Outline position must be an integer.");
  return Math.max(min, Math.min(max, value));
}

function text(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : text(value);
}

function number(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function normalizeWorkspaceIcon(icon?: string): string {
  const value = icon?.trim();
  if (value && /^[a-z0-9][a-z0-9-]*$/.test(value)) return value;
  return workspaceIcons[Math.floor(Math.random() * workspaceIcons.length)] ?? "folder-tree";
}
