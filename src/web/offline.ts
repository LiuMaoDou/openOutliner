import { putState, putUpdate, type BlockUpdate, type Head } from "./databaseBlocks";
import { encodeRecovery, decodeRecovery } from "./recoveryFile";
import { saveLocalFile } from "./saveFile";
import { DIRECT_SYNC_BYTES, MAX_STAGED_SYNC_BYTES, MAX_SYNC_CHANGES, SYNC_CHUNK_BYTES } from "../backend/shared/uploadLimits.js";
import { exportNativeArchive, parseNativeArchive, restoreNativeArchive } from "../backend/importExport/nativeArchive.js";
import { activateStore, activeKey, commitsKey, defaultStore, diagnose, openStore, readRecords, selectedStore, StorageFailure, transaction } from "./storageHealth";
import { checkLocal, openLocal } from "./localDatabase";
import { SCHEMA_VERSION } from "../backend/shared/schema.js";
import { needsStoredUpgrade, upgradeStoredState } from "../backend/shared/storedState.js";
import { OutlinerService, NotFoundError } from "../backend/services/outliner.js";
import { CreationJournal, parseCreationBackup, replayCreation, type CreationIntent } from "./creationJournal";
import { dispatch } from "../backend/shared/dispatch.js";
import { changesBetween, replaceSnapshot, restorationKeys, snapshot, validateTrees, type Change, type Snapshot } from "../backend/shared/sync.js";
import { DraftJournal, draftPatch, parseDraftBackup, type DraftField, type EditorDraft } from "./editorDrafts";
import { backupBeforeSync, incomingRemovalConflicts, removedSystemWorkspaceNames, type SnapshotBackup } from "../backend/shared/syncSafety.js"

import { appendCopies, readCopies, readCopy, type ConflictCopy } from "./conflictArchive"
import { checkReview, resolveFields, type Review, type Side } from "./conflictReview"
import { deletionPlan, restoreSelected, verifiedMerge, type DeletionLog } from "./deletionReview"
interface Conflict { removal?: boolean; current: Snapshot; conflicts: string[]; id?: string; canMerge?: boolean }
interface Saved { restoreKeys?: string[]; detached?: boolean; bytes: Uint8Array; base: Snapshot; revision: string; conflict?: Conflict; backups: SnapshotBackup[]; schemaVersion?: number }
import { applyExactDelta, canonicalSnapshot, type FullEnvelope, type SyncEnvelope } from "../backend/shared/syncProtocol.js";
import { waitForOutlineIdle } from "./scrollIdle"
import { runDatabase } from "./databaseClient"
import { digestSnapshot, unpackBaseline } from "./databaseTasks"
export interface SyncStatus { failure?: ReturnType<typeof diagnose>; detached?: boolean; text: string; pending: number; needsLogin?: boolean; conflict?: string[]; conflictId?: string; canRecheckDeletions?: boolean; error?: string; localSaveError?: string; drafts?: number; archivedDrafts?: number; pendingCreations?: number; draftConflicts?: EditorDraft[]; ready: boolean }
let status: SyncStatus = { text: "正在读取本机数据…", pending: 0, ready: false };
const listeners = new Set<() => void>();
export const subscribeSync = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const getSyncStatus = () => status;
function report(next: Partial<SyncStatus>) { status = { ...status, ...next }; listeners.forEach(listener => listener()); }
let journal: DraftJournal;
let creations: CreationJournal;
const knownStore = "openoutliner-last-local-save";
let currentStore = defaultStore;
let starting = true;
let blockStore = false;
const committedImages = new WeakMap<Uint8Array, Head>();
function assertActive() {
  if (selectedStore() !== currentStore) throw new DOMException("其他窗口已切换数据库，请重新加载。", "InvalidStateError");
}
function rememberStore() {
  try { localStorage.setItem(knownStore, currentStore); } catch { /* Optional loss detection. */ }
}
function startupFailed(error: unknown) {
  const failure = diagnose(error);
  report({ failure, ready: false, text: failure.advice, error: failure.detail });
}
let committedRestores = new Set<string>();
const activeCreations = new Set<string>();
let journalError: string | undefined;
const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();
const draftSaveErrors = new Map<string, string>();
function newOwner() {
  return currentStore === defaultStore ? crypto.randomUUID() : currentStore + ":" + crypto.randomUUID();
}
async function claimEditorOwner(candidate: string): Promise<string> {
  return new Promise<string>(resolve => {
    void navigator.locks.request(`openoutliner-editor-${candidate}`, { ifAvailable: true }, async lock => {
      if (!lock) { resolve(await claimEditorOwner(newOwner())); return; }
      resolve(candidate);
      await new Promise<void>(() => {});
    }).catch(() => resolve(newOwner()));
  });
}
async function initializeJournal() {
  const ownerKey = currentStore === defaultStore ? "openoutliner-editor-owner" : "openoutliner-editor-owner-" + currentStore;
  let owner: string = newOwner();
  try { owner = sessionStorage.getItem(ownerKey) || owner; } catch { /* Use a new owner when session storage is unavailable. */ }
  // Duplicating a browser tab copies sessionStorage. Claim the owner so the two
  // live tabs still get independent journal keys; reloads retain their old keys.
  if (navigator.locks) owner = await claimEditorOwner(owner);
  try { sessionStorage.setItem(ownerKey, owner); } catch { /* Drafts remain discoverable in the recovery panel. */ }
  let draftStorage: Storage;
  try { draftStorage = localStorage; } catch {
    draftStorage = { length: 0, key: () => null, getItem: () => null, removeItem: () => {}, clear: () => {}, setItem: () => { throw new Error("浏览器不允许保存编辑草稿，请保持页面打开并检查存储权限。"); } };
  }
  const isRestoreCommitted = (id: string) => committedRestores.has(id);
  journal = new DraftJournal(draftStorage, owner, isRestoreCommitted);
  creations = new CreationJournal(draftStorage, owner, isRestoreCommitted);
}
function updateDraftStatus() {
  if (!journal) return;
  try {
    const entries = journal.list(), drafts = entries.filter(draft => !draft.archived);
    const draftError = journalError || [...draftSaveErrors.values()][0];
    report({ drafts: drafts.length, pendingCreations: creations?.list().length ?? 0, archivedDrafts: entries.length - drafts.length, draftConflicts: drafts.filter(draft => draft.conflict), ...(draftError ? { localSaveError: draftError } : {}) });
  } catch (error) { report({ localSaveError: error instanceof Error ? error.message : "无法读取编辑草稿。" }); }
}
export function beginCreation(tempId: string, parentId: string, position: number, title: string) {
  const id = tempId.slice(5);
  try {
    creations.begin(id, parentId.startsWith("temp-") ? parentId.slice(5) : parentId, position, title);
    activeCreations.add(id);
    updateDraftStatus();
  } catch (error) {
    journalError = error instanceof Error ? error.message : "无法保存新建大纲，请检查本机存储。";
    report({ localSaveError: journalError });
    throw error;
  }
}
export function stageCreation(tempId: string, patch: Partial<Pick<CreationIntent, "title" | "body" | "cancelled">>) {
  if (!tempId.startsWith("temp-")) return;
  try { creations.stage(tempId.slice(5), patch); }
  catch (error) {
    journalError = error instanceof Error ? error.message : "新建大纲草稿尚未持久保存。";
    report({ localSaveError: journalError });
  }
  updateDraftStatus();
}
export function pendingCreation(tempId: string) { return creations?.get(tempId.slice(5)); }
export function pendingCreationList() { return creations?.list() ?? []; }
export function endCreation(tempId: string, saved: boolean) {
  const id = tempId.slice(5), intent = creations?.get(id);
  activeCreations.delete(id);
  if (saved && intent) {
    try { creations.acknowledge(intent); } catch (error) { report({ localSaveError: String(error) }); }
  }
  updateDraftStatus();
}

export async function recoverPendingCreations(automatic = false) {
  if (!creations || !navigator.locks) return;
  const replay = async (intent: CreationIntent) => {
    if (activeCreations.has(intent.id)) return;
    try {
      await locked(async () => {
        const current = creations.list().find(item => item.id === intent.id && item.owner === intent.owner);
        if (!current) return;
        const state = await read();
        if (!state) return;
        const { db, sql } = await openLocal(state.bytes);
        try {
          const service = new OutlinerService(sql);
          service.importTransaction(() => replayCreation(current, service, error => error instanceof NotFoundError));
          state.bytes = db.export();
          await save(state);
          creations.acknowledge(current);
        } finally { db.close(); }
      });
    } catch (error) {
      report({ localSaveError: error instanceof Error ? error.message : "待创建大纲恢复失败，草稿已保留。" });
    }
  };
  for (const intent of creations.list().sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))) {
    if (automatic && currentStore !== defaultStore && !intent.owner.startsWith(currentStore + ":")) continue;
    if (intent.owner === creations.owner) await replay(intent);
    else await navigator.locks.request(`openoutliner-editor-${intent.owner}`, { ifAvailable: true }, async lock => {
      if (lock) await replay(intent);
    });
  }
  updateDraftStatus();
  await refreshStatus();
  changed();
  window.dispatchEvent(new Event("outliner-sync"));
  schedule();
}
export function beginNodeEdit(nodeId: string, field: DraftField, expectedValue: string) { journal.begin(nodeId, field, expectedValue); }
export function readNodeDraft(nodeId: string, field: DraftField) { return journal?.get(nodeId, field)?.value; }
export function stageNodeDraft(nodeId: string, field: DraftField, value: string, expectedValue: string) {
  const key = `${nodeId}:${field}`;
  try {
    const draft = journal.stage(nodeId, field, value, expectedValue);
    // The recovery write remains synchronous on every input. Only the first
    // key in a burst changes the count shown by the sync panel.
    if (!draftTimers.has(key) || draft.conflict || journalError) updateDraftStatus();
    if (journalError && !journal.hasVolatileDrafts()) { journalError = undefined; report({ localSaveError: [...draftSaveErrors.values()][0] }); }
  } catch (error) { journalError = error instanceof Error ? error.message : "编辑草稿尚未保存，请勿关闭页面。"; updateDraftStatus(); }
  clearTimeout(draftTimers.get(key));
  draftTimers.set(key, setTimeout(() => { draftTimers.delete(key); void flushNodeDraft(nodeId, field).catch(() => {}); }, 300));
}
export async function endNodeEdit(nodeId: string, field: DraftField) {
  const session = journal.session(nodeId, field);
  try { await flushNodeDraft(nodeId, field); } finally { if (session) journal.end(nodeId, field, session); }
}
export async function flushNodeDraft(nodeId: string, field: DraftField): Promise<void> {
  const key = `${nodeId}:${field}`;
  clearTimeout(draftTimers.get(key)); draftTimers.delete(key);
  let didSave = false;
  await locked(async () => {
    // Read after acquiring the data lock, so two flush requests cannot commit
    // the same outdated journal version while a newer edit is being staged.
    const draft = journal.get(nodeId, field);
    if (!draft) return;
    if (draft.conflict) throw new Error(draft.conflict.message);
    assertActive();
    const stored = blockStore ? await runDatabase("storedMutation", currentStore, { draft }) : undefined;
    let conflict: string | null | undefined;
    if (stored) {
      acceptStoreRead(stored.commits);
      conflict = stored.conflict;
      if (stored.update) {
        await saveUpdate(stored.update);
        didSave = true;
      }
    } else {
      const state = await read();
      if (!state) throw new Error("请先完成首次同步，编辑草稿已保留。");
      const result = await runDatabase("draft", state.bytes, draft);
      conflict = result.conflict;
      if (result.bytes) {
        state.bytes = result.bytes;
        await save(state);
        didSave = true;
      }
    }
    if (conflict !== undefined) {
      const message = conflict === null ? "编辑的节点已被删除，草稿已保留。" : "另一个页面或设备修改了同一字段，草稿与当前内容均已保留。";
      journal.conflict(draft, conflict, message);
      updateDraftStatus();
      throw new Error(message);
    }
    journal.acknowledge(draft);
    draftSaveErrors.delete(key);
    if (!draftSaveErrors.size && !journal.hasVolatileDrafts()) {
      journalError = undefined;
      if (status.localSaveError !== undefined) report({ localSaveError: undefined });
    }
    window.dispatchEvent(new CustomEvent("outliner-draft-saved", { detail: { nodeId, field, value: draft.value } }));
    // History and reminders can now read the same committed database.
    if (didSave) changed();
  }).catch(error => {
    window.dispatchEvent(new CustomEvent("outliner-draft-error", { detail: { nodeId, field, error } }))
    if (!journal.get(nodeId, field)?.conflict) {
      const message = error instanceof Error ? error.message : "草稿尚未保存到本机数据库。";
      draftSaveErrors.set(key, message);
      report({ localSaveError: message });
    }
    throw error;
  });
  updateDraftStatus();
  if (didSave) { await refreshStatus(); schedule(); }
}
export async function flushAllNodeDrafts() {
  if (!journal) return;
  // A conflict for another node should be resolved explicitly, but must not
  // prevent saving unrelated work or silently discard the conflict draft.
  for (const draft of journal.list()) if (draft.owner === journal.owner && !draft.archived && !draft.conflict) {
    try { await flushNodeDraft(draft.nodeId, draft.field); }
    catch (error) { if (!journal.get(draft.nodeId, draft.field)?.conflict) throw error; }
  }
}
let storage: Promise<IDBDatabase> | undefined;
function store() {
  assertActive();
  return storage ??= openStore(currentStore, { onClosed: () => { storage = undefined; } }).catch(error => {
    storage = undefined;
    throw error;
  });
}

function acceptStoreRead(commits: string[]) {
  assertActive();
  committedRestores = new Set(commits);
  if (currentStore === defaultStore && localStorage.getItem(knownStore)?.startsWith(defaultStore + "-")) {
    throw new DOMException("上次使用的恢复副本标记缺失，请核对数据后恢复。", "InvalidStateError");
  }
}

async function read(): Promise<Saved | undefined> {
  const storage = await store();
  const { state, commits, head } = await readRecords<Saved>(storage);
  blockStore = !!head;
  acceptStoreRead(commits);
  if (state === undefined) {
    if (currentStore !== defaultStore || localStorage.getItem(knownStore) || journal?.list().length || creations?.list().length) {
      throw new DOMException("曾使用的本机数据已缺失，请核对备份后恢复。", "NotFoundError");
    }
    return;
  }
  if (!state?.bytes) throw new StorageFailure("检查 SQLite", new Error("本机数据库内容缺失"));
  if (!needsStoredUpgrade(state)) {
    if (head) committedImages.set(state.bytes, head);
    return state;
  }
  const { db, sql } = await openLocal(state.bytes);
  try {
    const upgraded = upgradeStoredState(state, sql, db.export());
    upgraded.revision = await digestSnapshot(canonicalSnapshot(upgraded.base))
    checkLocal(sql);
    await transaction(storage, "readwrite", records => {
      const backupKey = `before-schema-${state.schemaVersion ?? 0}`;
      const backup = records.get(backupKey);
      backup.onsuccess = () => {
        if (backup.result === undefined) records.put(state, backupKey);
        putState(records, upgraded);
      };
      return () => undefined;
    });
    return upgraded;
  } finally { db.close(); }
}
function savedLocally() {
  rememberStore();
  if (status.localSaveError && !journalError && !draftSaveErrors.size && !journal?.hasVolatileDrafts()) report({ localSaveError: undefined });
}
function saveFailed(error: unknown): never {
  report({ localSaveError: `保存到本机失败，本次修改尚未保存。${error instanceof Error ? error.message : ""}` });
  throw error;
}
async function saveUpdate(update: BlockUpdate) {
  try {
    await transaction(await store(), "readwrite", (records, abort) => {
      putUpdate(records, update, abort);
      return () => undefined;
    });
    savedLocally();
  } catch (error) { saveFailed(error); }
}
async function save(value: Saved, restoreId?: string, copies: SnapshotBackup[] = [], synced = false, finishBatch = false): Promise<void> {
  try {
    const db = await store();
    blockStore = await transaction(db, "readwrite", records => {
      if (finishBatch) records.delete(batchKey)
      appendCopies(records, copies)
      const divided = putState(records, value, committedImages.get(value.bytes), synced);
      if (restoreId) records.put([...committedRestores, restoreId], commitsKey);
      return () => divided;
    });
    savedLocally();
    if (restoreId) committedRestores.add(restoreId);
  } catch (error) { saveFailed(error); }
}
const locked = <T>(fn: () => Promise<T>) => {
  if (!navigator.locks) return Promise.reject(new Error("此浏览器不支持安全的离线存储，请使用新版浏览器并通过 HTTPS 访问。"));
  return navigator.locks.request("openoutliner-data", { signal: AbortSignal.timeout(15_000) }, fn);
};
const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("openoutliner-data") : null;
function changed() {
  channel?.postMessage("changed");
  window.dispatchEvent(new Event("outliner-data-changed"));
}
channel?.addEventListener("message", () => {
  if (starting || status.failure) return;
  window.dispatchEvent(new Event("outliner-sync"));
  void refreshStatus().catch(error => report({ localSaveError: diagnose(error).advice }));
});
let cloudReachable: boolean | undefined;
function canRecheckDeletions(conflict?: Conflict) {
  // Pending conflicts from older builds predate the explicit removal flag.
  return !!conflict?.id && (conflict.removal ??
    (!conflict.canMerge && conflict.conflicts[0]?.startsWith("云端快照缺少本机已有的")))
}
function publishLocalStatus(state: Pick<Saved, "detached" | "conflict">, count: number) {
  updateDraftStatus();
  report({ ready: true, detached: state.detached, pending: count, conflict: state.conflict?.conflicts, conflictId: state.conflict?.id,
    canRecheckDeletions: !state.detached && canRecheckDeletions(state.conflict), text: state.detached ? "本机恢复副本 · 已暂停同步" : state.conflict ? "同步冲突 · 本机修改已保留" : status.draftConflicts?.length ? "编辑冲突 · 两份内容已保留" : status.drafts ? "编辑草稿已保留 · 等待写入本机数据库" : count ? `已保存到本机 · ${count} 条待同步` : !(cloudReachable ?? navigator.onLine) ? "离线 · 数据已保存在本机" : status.error ? "已保存到本机 · 等待连接云端" : "已同步" });
}
async function countPending(count: number) {
  if (count) return count
  return transaction(await store(), "readonly", records => {
    const pending = records.count(batchKey)
    return () => pending.result
  })
}
async function refreshStatus(check = false) {
  await locked(async () => {
    if (!check && status.ready) {
      assertActive();
      const summary = await runDatabase("storedStatus", currentStore);
      if (summary) {
        acceptStoreRead(summary.commits);
        publishLocalStatus({}, await countPending(summary.pending));
        return;
      }
    }
    const state = await read();
    if (!state) return;
    const pending = await runDatabase("status", state.bytes, state.base, check);
    if (check && state.conflict && !state.conflict.id) {
      // Preserve legacy pending versions before the first post-upgrade edit.
      const { current, conflicts } = state.conflict
      await captureConflict(state, current, conflicts)
    }
    if (check) rememberStore();
    publishLocalStatus(state, await countPending(pending));
  });
}
async function network(method: string, body?: unknown, revision?: string, incremental = true): Promise<Response> {
  const payload = body ? JSON.stringify(body) : undefined;
  const query = incremental ? "?" + new URLSearchParams({ incremental: "1", ...(revision ? { baseRevision: revision } : {}) }) : "";
  const blob = payload ? new Blob([payload], { type: "application/json" }) : undefined;
  if (blob && blob.size > DIRECT_SYNC_BYTES) return stagedSync(blob, query);
  return fetch("/api/sync" + query, { method, headers: { "content-type": "application/json" }, body: payload, cache: "no-store", signal: AbortSignal.timeout(12000) });
}
async function stagedSync(blob: Blob, query: string): Promise<Response> {
  if (blob.size > MAX_STAGED_SYNC_BYTES) throw new Error("待同步数据超过 256 MiB，本机数据已保留；请先下载恢复备份。");
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())),
    byte => byte.toString(16).padStart(2, "0")).join("");
  const start = await fetch("/api/sync/uploads", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ bytes: blob.size, digest }), cache: "no-store", signal: AbortSignal.timeout(30000) });
  if (start.status === 401) return start;
  if (!start.ok) throw new Error(`云端暂不能分片同步（${start.status}），本机数据已保留。`);
  const info = await start.json() as { id?: string; chunkBytes?: number };
  if (typeof info.id !== "string" || !/^[0-9a-f-]{36}$/.test(info.id) ||
      !Number.isSafeInteger(info.chunkBytes) || info.chunkBytes! < 1 || info.chunkBytes! > SYNC_CHUNK_BYTES) {
    throw new Error("无效的云端分片同步配置，本机数据已保留。");
  }
  const root = "/api/sync/uploads/" + info.id;
  let committed = false;
  try {
    const chunkBytes = info.chunkBytes!;
    for (let offset = 0, index = 0; offset < blob.size; offset += chunkBytes, index++) {
      const response = await fetch(root + "/" + index, { method: "POST", headers: { "content-type": "application/octet-stream" },
        body: blob.slice(offset, offset + chunkBytes), cache: "no-store", signal: AbortSignal.timeout(30000) });
      if (response.status === 401) return response;
      if (!response.ok) throw new Error(`分片上传中断（${response.status}），本机数据已保留。`);
      const ack = await response.json() as { received?: number };
      if (ack.received !== Math.min(offset + chunkBytes, blob.size)) throw new Error("分片上传确认不一致，本机数据已保留。");
    }
    const result = await fetch(root + "/commit" + query, { method: "POST", cache: "no-store", signal: AbortSignal.timeout(120000) });
    committed = true; // The server discards staging even on merge conflict.
    return result;
  } finally {
    if (!committed) {
      await fetch(root + "/abort", { method: "POST", signal: AbortSignal.timeout(5000) }).catch(() => {});
    }
  }
}
// Share one locked snapshot only among reads issued together (e.g. tree,
// tags and undo history). The worker verifies the committed bytes on every batch.
interface LocalRead {
  path: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}
let pendingReads: LocalRead[] | undefined;
function localRead<T>(path: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const request: LocalRead = { path, resolve: value => resolve(value as T), reject };
    if (pendingReads) {
      pendingReads.push(request);
      return;
    }
    const batch: LocalRead[] = [request];
    pendingReads = batch;
    queueMicrotask(() => { if (pendingReads === batch) pendingReads = undefined; });
    void locked(async () => {
      const paths = batch.map(item => item.path);
      assertActive();
      const stored = await runDatabase("storedRead", currentStore, paths);
      let results;
      if (stored) {
        acceptStoreRead(stored.commits);
        results = stored.results;
      } else {
        const state = await read();
        if (!state) throw new Error("首次使用需要联网并登录，完成数据下载后即可离线编辑。");
        results = await runDatabase("read", state.bytes, paths);
      }
      results.forEach((result, i) => {
        if (result.ok) batch[i].resolve(result.value);
        else batch[i].reject(result.error);
      });
    }).catch(error => { for (const item of batch) item.reject(error); });
  });
}

let pendingLocalWrites = 0;
export async function localRequest<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  if (method === "GET") return localRead<T>(path);
  pendingReads = undefined;
  pendingLocalWrites += 1;
  try {
    await flushAllNodeDrafts();
    const result = await locked(async () => {
      assertActive();
      const stored = blockStore ? await runDatabase("storedMutation", currentStore, { method, path, body }) : undefined;
      if (stored?.update) {
        acceptStoreRead(stored.commits);
        await saveUpdate(stored.update);
        changed();
        return stored.result as T;
      }
      const state = await read();
      if (!state) throw new Error("首次使用需要联网并登录，完成数据下载后即可离线编辑。");
      const write = await runDatabase("write", state.bytes, method, path, body);
      state.bytes = write.bytes;
      await save(state); // Resolve only after the IndexedDB transaction commits.
      changed();
      return write.result as T;
    });
    await refreshStatus();
    schedule();
    return result;
  } finally {
    pendingLocalWrites -= 1;
  }
}
let timer: ReturnType<typeof setTimeout> | undefined;
function deviceId() {
  const key = "openoutliner-device-id"
  try {
    const id = localStorage.getItem(key)
    if (id && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id)) return id
    const next = crypto.randomUUID()
    localStorage.setItem(key, next)
    return next
  } catch { return undefined }
}

const batchKey = "sync-pending-v1"
interface Upload {
  batchId: string
  deviceId?: string
  restoreKeys?: string[]
  changes: Change[]
}
interface PendingBatch { revision: string; body: Upload; hash: string }

// The sync lock serializes batches across tabs. Local edits hold only the
// data lock and never change this immutable before/after journal.
async function pendingBatch() {
  return transaction(await store(), "readonly", records => {
    const request = records.get(batchKey)
    return () => request.result as PendingBatch | undefined
  })
}

async function recordBatch(batch?: PendingBatch) {
  await transaction(await store(), "readwrite", records => {
    if (batch) records.put(batch, batchKey)
    else records.delete(batchKey)
    return () => undefined
  })
}

async function settleBatch(batch: PendingBatch) {
  const { batchId } = batch.body
  if (!/^[0-9a-f-]{36}$/.test(batchId) || batch.hash !== await digestSnapshot(JSON.stringify(batch.body))) {
    throw new Error("本机待同步记录校验失败，已保留原数据。")
  }
  const response = await fetch(`/api/sync/batches/${batchId}/settle`, {
    method: "POST", cache: "no-store", signal: AbortSignal.timeout(12000)
  })
  if (response.status === 401) {
    report({ needsLogin: true, text: "请登录以同步 · 本机数据保留" })
    return
  }
  if (!response.ok) throw new Error("暂时无法核对上次上传，修改仍保存在本机。")
  const receipt = await response.json()
  if (receipt.batchId !== batchId || typeof receipt.applied !== "boolean" ||
      receipt.hash !== (receipt.applied ? batch.hash : null) ||
      (receipt.applied ? !/^[a-f0-9]{64}$/.test(receipt.revision) : receipt.revision !== null)) {
    throw new Error("云端上传回执校验失败，本机修改已保留。")
  }
  return receipt.applied as boolean
}

function schedule() { clearTimeout(timer); timer = setTimeout(() => void synchronize("background"), 700); }
let syncingHere = false;
let reconnectQueued = false;
export async function synchronize(trigger: "background" | "reconnect" | "immediate" = "immediate"): Promise<void> {
  const reconnect = trigger === "reconnect";
  if (starting || status.failure || status.detached) return;
  if (!navigator.locks) { report({ error: "请使用支持 Web Locks 的浏览器，并通过 HTTPS 访问。", text: "无法启用离线保存" }); return; }
  // A reconnect can arrive while this tab is waiting for a slow response.
  // Keep one trailing check. Polls, focus events and other tabs still skip
  // a busy sync lock. Never hold the data lock while waiting here.
  if (reconnect && reconnectQueued) return;
  const queue = reconnect && syncingHere;
  if (queue) reconnectQueued = true;
  await navigator.locks.request("openoutliner-sync", { ifAvailable: !queue }, async lock => {
    if (queue) reconnectQueued = false;
    if (!lock || status.failure || status.detached || starting) return;
    syncingHere = true;
    try {
      // A failed draft save must not hold back changes already committed to IndexedDB.
      await flushAllNodeDrafts().catch(() => {});
      // Let a short fling finish before reading the database for a poll.
      // Never wait with the data lock, or defer draft writes and known uploads.
      if (trigger !== "immediate" && status.ready && !status.pending && !pendingLocalWrites) {
        await waitForOutlineIdle(240);
        if (status.failure || status.detached || starting) return;
      }
      for (let pass = 0; pass < 2; pass++) {
        if (!await syncOnce()) break
      }
    } catch (error) {
      await handleSyncError(error)
    } finally {
      syncingHere = false
    }
  }).catch(error => {
    if (queue) reconnectQueued = false
    throw error
  })

  async function syncOnce() {
    const sent = await locked(async () => {
      if (status.ready) {
        assertActive();
        const prepared = await runDatabase("storedSync", currentStore);
        if (prepared) {
          acceptStoreRead(prepared.commits);
          return { paused: false, ...prepared } as const;
        }
      }
      const state = await read();
      if (!state) return undefined;
      if (state.detached || state.conflict) return { paused: true, conflict: !state.detached && state.conflict } as const;
      const { changes, data } = await runDatabase("prepare", state.bytes, state.base);
      return { paused: false, base: state.base, revision: state.revision, restoreKeys: state.restoreKeys, changes, data: data ?? state.base } as const;
    });
    if (sent?.paused) {
      if (sent.conflict) await reconcileDeletions(sent.conflict, trigger === "background")
      await refreshStatus()
      return
    }
    // The browser can report offline while the sync endpoint is reachable.
    report({ text: "正在同步…", error: undefined })
    assertActive()
    let changes = sent?.changes ?? []
    let original = sent?.data
    let upload: Upload | undefined
    let acknowledged = false
    const previous = await pendingBatch()
    if (previous) {
      if (!sent || sent.revision !== previous.revision) throw new Error("待确认上传的基准已变更，已保留本机数据。")
      const applied = await settleBatch(previous)
      if (applied === undefined) return
      if (applied) {
        // Diff from what actually reached the server, even when a subsequent
        // offline edit reverted a field all the way to its original value.
        const base: Snapshot = unpackBaseline(sent.base)
        if (await digestSnapshot(canonicalSnapshot(base)) !== previous.revision) throw new Error("上传基准校验失败。")
        acknowledged = true
        changes = previous.body.changes
        original = applyExactDelta(base, changes)
      } else {
        await recordBatch()
      }
    }
    if (sent && changes.length && !acknowledged) {
      if (changes.length > MAX_SYNC_CHANGES) throw new Error("待同步记录超过 100000 条，本机数据已保留。请先下载恢复备份。")
      upload = { batchId: crypto.randomUUID(), changes, deviceId: deviceId(), restoreKeys: sent.restoreKeys }
      await recordBatch({ revision: sent.revision, body: upload, hash: await digestSnapshot(JSON.stringify(upload)) })
    }
    const response = await network(upload ? "POST" : "GET", upload, sent?.revision).catch(error => {
      cloudReachable = false;
      throw error;
    });
    cloudReachable = true;
    if (response.status === 401) { report({ needsLogin: true, text: "请登录以同步 · 本机数据保留" }); return; }
    if (response.status === 409) {
      const conflict = await response.json() as Conflict & { revision: string }
      if (await digestSnapshot(canonicalSnapshot(conflict.current)) !== conflict.revision) {
        throw new Error("冲突快照校验失败，本机数据已保留。")
      }
      const paused = await locked(async () => {
        const state = await read()
        if (!state) return
        // A 409 can also be caused by a harmless sibling shift above a
        // purged row. Give it the same receipt check as a download.
        const removal = incomingRemovalConflicts(state.base, conflict.current).length > 0
        await captureConflict(state, conflict.current, conflict.conflicts, true, removal, true)
        return state.conflict
      })
      if (paused?.removal) await reconcileDeletions(paused, false)
      await refreshStatus()
      changed()
      return
    }
    if (!response.ok) throw new Error(`云端暂不可用 (${response.status})，修改仍保存在本机。`);
    if (upload && response.headers.get("X-Sync-Batch") !== upload.batchId) throw new Error("缺少上传回执，将自动核对。")
    const envelope = await response.json() as SyncEnvelope;
    // Let a mobile fling finish before cloning the incoming tree or
    // refreshing the UI. The data lock is free for edits during this wait.
    if (sent && (changes.length || envelope.version === 1 || envelope.changes?.length)) {
      await waitForOutlineIdle();
    }
    let decoded: FullEnvelope | null;
    try {
      decoded = await runDatabase("decode", envelope, sent?.base, sent?.revision, changes.length > 0)
    } catch {
      if (envelope.version !== 2) throw new Error("云端快照校验失败，本机数据已保留。")
      // A failed delta never modifies local data. The upload, if any, was
      // already acknowledged; request an authoritative full snapshot.
      const fallback = await network("GET", undefined, undefined, false);
      if (!fallback.ok) throw new Error("增量同步校验失败，本机数据已保留。");
      const full = await fallback.json() as SyncEnvelope;
      if (full.version !== 1) throw new Error("同步协议不兼容，本机数据已保留。");
      decoded = await runDatabase("decode", full, undefined, undefined, true)
    }
    if (!decoded) {
      // A verified empty delta needs no merge. Include edits made in flight.
      report({ needsLogin: false, error: undefined });
      await refreshStatus();
      return;
    }
    const remote = decoded;
    let remoteChanged = false;
    const firstLoad = !status.ready;
    const applied = await locked(async () => {
      const state = await read();
      // Re-read under the lock and merge edits made during the network request.
      const result = await runDatabase("apply", state?.bytes, remote.data, original, changes);
      if (result.conflicts) {
        if (!state) throw new Error(result.conflicts.join(" "));
        if (changes.length && original) {
          state.base = unpackBaseline(original)
          state.revision = await digestSnapshot(canonicalSnapshot(state.base))
        }
        await captureConflict(state, remote.data, result.conflicts, !result.removal, result.removal, true)
        return state.conflict;
      }
      remoteChanged = !!result.bytes;
      const bytes = result.bytes ?? state?.bytes;
      if (!bytes) throw new Error("本机数据库内容缺失");
      const backups = result.backup
        ? backupBeforeSync(state?.backups ?? [], result.backup)
        : state?.backups ?? [];
      let committed = state;
      if (!committed || remoteChanged || changes.length || committed.revision !== remote.revision) {
        committed = { bytes, base: remote.data, revision: remote.revision, backups, schemaVersion: SCHEMA_VERSION };
        if (result.pending && state?.restoreKeys) {
          const allowed = new Set(state.restoreKeys)
          committed.restoreKeys = restorationKeys(remote.data, (await runDatabase("prepare", bytes, remote.data)).data ?? remote.data)
            .filter(key => allowed.has(key))
        }
        await save(committed, undefined, [], result.pending === 0, true)
      }
      report({ needsLogin: false, error: undefined });
      publishLocalStatus(committed, result.pending);
      return true;
    });
    if (applied !== true) {
      if (applied) await reconcileDeletions(applied, false)
      await refreshStatus()
    }
    if (remoteChanged) {
      channel?.postMessage("changed");
      // The first mount already fetches the initial workspace and reminders.
      if (!firstLoad) window.dispatchEvent(new Event("outliner-sync"));
    }
    return applied === true && status.pending > 0
  }

  async function handleSyncError(error: unknown) {
    if (status.ready && (error instanceof StorageFailure || error instanceof DOMException && error.name === "InvalidStateError")) {
      report({ localSaveError: diagnose(error).advice, text: "本机数据访问失败" });
      return;
    }
    if (!status.ready && error instanceof StorageFailure && error.stage !== "加载 SQLite 模块") {
      startupFailed(error);
      return;
    }
    await refreshStatus().catch(() => {});
    report({ text: status.ready ? "暂未连接云端 · 本机保存可用" : "尚未完成首次同步", error: error instanceof TypeError ? "连接云端失败，将自动重试。" : error instanceof Error ? error.message : "连接失败，请重试" });
  }
}
export async function enterRecovery() {
  if (status.ready || starting) return;
  await navigator.locks.request("openoutliner-sync", { ifAvailable: true }, lock => {
    if (!lock) throw new Error("同步仍在进行，请稍后重试。");
    if (!status.ready) startupFailed(new DOMException("本机尚无可用副本，可从云端或 JSON 备份恢复。", "NotFoundError"));
  });
}

export async function initializeOffline() {
  try {
    currentStore = selectedStore();
    if (!navigator.locks || !crypto.randomUUID) throw new DOMException("请使用支持 Web Locks 的浏览器，通过 HTTPS 或 localhost 打开应用。", "InvalidStateError");
    await initializeJournal();
    updateDraftStatus();
    try { await refreshStatus(true); }
    catch (error) {
      // A transient open failure may clear on a fresh connection. Do not loop on corruption.
      if (!(error instanceof StorageFailure) || error.stage !== "打开 IndexedDB" ||
          !["Error", "UnknownError"].includes((error.cause as Error)?.name)) throw error;
      await new Promise(resolve => setTimeout(resolve, 350));
      await refreshStatus(true);
    }
    if (status.ready) {
      // Older journals belong to the original dataset. Require explicit replay after a switch.
      if (status.pendingCreations) await recoverPendingCreations(true).catch(() => {});
      await flushAllNodeDrafts().catch(() => {});
    }
  } catch (error) {
    updateDraftStatus();
    startupFailed(error);
    return;
  } finally { starting = false; }
  void synchronize();
  window.addEventListener("online", () => void synchronize("reconnect"));
  window.addEventListener("offline", () => void synchronize("background"));
  window.addEventListener("focus", () => void synchronize("background"));
  window.addEventListener("focusout", schedule);
  window.addEventListener("storage", event => {
    if (event.key === activeKey || event.key === null) {
      try { assertActive(); }
      catch (error) {
        // Keep the editor mounted so volatile drafts can still be exported.
        report({ localSaveError: diagnose(error).advice, text: "本机数据库已切换" });
        return;
      }
    }
    updateDraftStatus();
  });
  window.addEventListener("beforeunload", event => {
    // Durable drafts are replayed on reload. Only an actual failed journal
    // write needs the browser's leave-page warning.
    if (journal.hasVolatileDrafts() || creations.hasVolatileEntries()) { event.preventDefault(); event.returnValue = ""; }
  });
  setInterval(() => { if (document.visibilityState === "visible") void synchronize("background"); }, 15000);
  // Persistence is best effort; only a completed transaction is called saved.
  void navigator.storage?.persist?.().catch(() => {});
}
export async function authenticate(password: string) {
  const response = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }), signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error((await response.json()).error ?? "登录失败");
}
export async function signIn(password: string) {
  await authenticate(password);
  report({ needsLogin: false });
  if (status.detached) await compareRecovery();
  else await synchronize();
}
// Save both sides in the same transaction that pauses synchronization.
// Later local changes cannot mutate the version captured at detection time.
function keepPair(current: Snapshot, reasons: string[], archive: ReturnType<typeof exportNativeArchive>) {
  const id = crypto.randomUUID(), date = new Date().toISOString()
  const copies: ConflictCopy[] = [
    { date, data: current, conflict: { id, side: "cloud", reasons } },
    { date, data: archive.local, outlineHistory: archive.outlineHistory, conflict: { id, side: "local", reasons } }
  ]
  return { id, copies }
}

async function captureConflict(state: Saved, current: Snapshot, conflicts: string[], canMerge = false, removal?: boolean, finishBatch = false) {
  if (state.conflict?.id) return
  const { db, sql } = await openLocal(state.bytes)
  try {
    const { id, copies } = keepPair(current, conflicts, exportNativeArchive(sql))
    state.conflict = { id, current, conflicts, canMerge, removal }
    await save(state, undefined, copies, false, finishBatch)
  } finally { db.close() }
}

let reviewedDeletion: { id: string; retryAt: number } | undefined

// Called with the sync lock only. Offline clients may have persisted this
// conflict before receipts existed. Never wait for HTTP under the data lock.
async function reconcileDeletions(conflict: Conflict, background: boolean) {
  if (!canRecheckDeletions(conflict)) return
  // A receipt can arrive later without changing the cloud content revision.
  if (background && reviewedDeletion && reviewedDeletion.id === conflict.id && Date.now() < reviewedDeletion.retryAt) return
  const response = await fetch("/api/sync/deletions", { cache: "no-store", signal: AbortSignal.timeout(12000) })
  if (response.status === 401) { report({ needsLogin: true }); return }
  if (!response.ok) throw new Error("暂时无法读取云端删除记录，双方版本已保留。")
  const log: DeletionLog = await response.json()
  if (!Array.isArray(log.removals) || !log.revision) return
  const sameRevision = await digestSnapshot(canonicalSnapshot(conflict.current)) === log.revision
  const cloud = sameRevision ? conflict.current : (await pullRecovery())?.data
  if (!cloud || !cloud.workspaces.length || await digestSnapshot(canonicalSnapshot(cloud)) !== log.revision) return
  const unsafe = () => status.localSaveError || pendingLocalWrites || journal.list().some(item => !item.archived) || creations.list().length
  const resolved = await locked(async () => {
    assertActive()
    const state = await read()
    if (!state || state.detached || state.conflict?.id !== conflict.id || unsafe()) return false
    const { db, sql } = await openLocal(state.bytes)
    try {
      const archive = exportNativeArchive(sql)
      const result = await verifiedMerge(state.base, archive.local, cloud, log, digestSnapshot)
      if (!result || (conflict.canMerge && !result.verified.length)) {
        reviewedDeletion = { id: conflict.id!, retryAt: Date.now() + 60000 }
        return false
      }
      const original = await readCopy(await store(), { id: conflict.id!, side: "local" })
      const remote = await readCopy(await store(), { id: conflict.id!, side: "cloud" })
      const copies: ConflictCopy[] = []
      if (!sameRevision || !remote || !original || changesBetween(original.data, archive.local).length) {
        copies.push(...keepPair(cloud, ["已核对删除记录，保留同步前后的版本。"], archive).copies)
      }
      replaceSnapshot(sql, result.merged)
      if (unsafe()) return false
      await save({ ...state, bytes: db.export(), base: cloud, revision: log.revision, conflict: undefined }, undefined, copies, !result.pending)
      return { pending: result.pending }
    } finally { db.close() }
  })
  if (resolved) {
    report({ needsLogin: false, error: undefined })
    changed()
    window.dispatchEvent(new Event("outliner-sync"))
    // Queue one ordinary upload behind this sync lock, after the new base,
    // archived copies and pending additions have committed together. A phone
    // may suspend background timers as soon as the user switches apps.
    if (resolved.pending) void synchronize("reconnect")
  }
}

export async function conflictRecords() {
  const { state, history } = await locked(async () => ({ state: await read(), history: await readCopies(await store()) }))
  if (!state) throw new Error("本机数据尚未就绪。")
  const copies = history.map(({ conflict, date, data }) => ({ ...conflict, date, data }))
  let review: Review | undefined
  if (state.conflict) {
    const { db, sql } = await openLocal(state.bytes)
    try {
      const { id, current, conflicts, canMerge } = state.conflict
      review = { id, cloud: current, base: state.base, local: snapshot(sql),
        reasons: conflicts, detached: state.detached, canMerge: !!canMerge && !state.detached }
    } finally { db.close() }
  }
  return { review, copies }
}

type RemovalChoice = { restore: ReadonlySet<string> }
export async function resolveConflict(review: Review, choice: Side | ReadonlyMap<string, Side> | RemovalChoice) {
  await flushAllNodeDrafts()
  await locked(async () => {
    const state = await read();
    if (!state?.conflict) throw new Error("此冲突已处理，请刷新冲突记录。")
    const { db, sql } = await openLocal(state.bytes);
    try {
      const archive = exportNativeArchive(sql)
      const local = archive.local, cloud = state.conflict.current
      const { id, conflicts: reasons } = state.conflict
      checkReview(review, local, state.base, cloud, id)
      const copies: ConflictCopy[] = []
      const original = id && await readCopy(await store(), { id, side: "local" })
      if (!id || !original || !await readCopy(await store(), { id, side: "cloud" })) {
        // A pending conflict may predate conflict history.
        copies.push(...keepPair(cloud, reasons, archive).copies)
      } else if (changesBetween(original.data, local).length) {
        copies.push({ date: new Date().toISOString(), data: local, outlineHistory: archive.outlineHistory,
          conflict: { id, side: "later", reasons } })
      }
      if (state.detached && choice === "local" && removedSystemWorkspaceNames(cloud, local).length) {
        throw new Error("恢复副本缺少云端系统工作区，不能覆盖云端。");
      }
      if (choice !== "local") {
        let target = cloud
        if (choice !== "cloud") {
          if (state.detached) throw new Error("请核对整套数据。")
          if ("restore" in choice) {
            const plan = deletionPlan(review)
            if (!plan) throw new Error("此冲突不能逐项处理，请重新核对。")
            target = restoreSelected(plan.source, plan.merged, choice.restore, true)
          } else {
            if (!state.conflict.canMerge) throw new Error("请核对整套数据。")
            target = resolveFields(review, choice)
          }
        }
        replaceSnapshot(sql, target)
        state.bytes = db.export()
      }
      state.detached = false;
      // The next delta must start at the reviewed snapshot, even when
      // choosing local content. A later cloud edit still goes through merge.
      state.restoreKeys = choice === "local" || typeof choice !== "string" && "restore" in choice
        ? restorationKeys(cloud, snapshot(sql)) : undefined
      state.base = cloud;
      state.revision = await digestSnapshot(canonicalSnapshot(cloud));
      state.conflict = undefined;
      await save(state, undefined, copies);
    } finally { db.close(); }
  });
  await refreshStatus(); changed(); window.dispatchEvent(new Event("outliner-sync"));
  void synchronize();
}
async function withHistory(state: Saved | undefined) {
  if (!state) return
  const history = await readCopies(await store())
  return { ...state, backups: [...state.backups, ...history] }
}

export async function downloadRecovery() {
  const state = await locked(async () => withHistory(await read()));
  if (!state) return;
  const { db, sql } = await openLocal(state.bytes);
  try {
    const blob = encodeRecovery({ ...exportNativeArchive(sql), base: state.base, conflict: state.conflict, backups: state.backups, editorDrafts: journal.list(), pendingCreations: creations.list() });
    const now = new Date();
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(value => String(value).padStart(2, "0")).join("-");
    const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(value => String(value).padStart(2, "0")).join("-");
    await saveLocalFile(blob, `openoutliner-backup-${date}_${time}.json`);
  } finally { db.close(); }
}

export function pendingEditorDrafts() { return journal?.list().filter(draft => !draft.archived) ?? []; }
export function archivedEditorDrafts() { return journal?.list().filter(draft => draft.archived) ?? []; }
export function recoverArchivedEditorDraft(id: string) { journal.recoverArchive(id); updateDraftStatus(); }
export async function resolveEditorDraft(id: string, choice: "draft" | "current", version?: string) {
  let resolved: { nodeId: string; field: DraftField; value?: string } | undefined;
  await locked(async () => {
    const draft = journal.list().find(item => item.id === id && !item.archived);
    if (!draft) return;
    if (version && draft.version !== version) throw new Error("草稿已变化，请重新核对。")
    resolved = { nodeId: draft.nodeId, field: draft.field };
    if (choice === "draft") {
      const state = await read();
      if (!state) throw new Error("请先完成首次同步。");
      const { db, sql } = await openLocal(state.bytes);
      try {
        const service = new OutlinerService(sql);
        const current = service.getNode(draft.nodeId)[draft.field] ?? "";
        const reviewed = draft.conflict ? draft.conflict.current : draft.expected;
        if (current !== reviewed && current !== draft.value) {
          journal.conflict(draft, current, "当前内容已更改，请查看两份内容后再选择。");
          updateDraftStatus();
          throw new Error("当前内容已更改，请查看两份内容后再选择。");
        }
        // Explicitly adopting a conflicting draft still retains the replaced
        // database version and both field values in the downloadable recovery.
        state.backups.push({ date: new Date().toISOString(), data: snapshot(sql) });
        dispatch(service, "PATCH", `/api/nodes/${draft.nodeId}`, draftPatch(draft.field, draft.value));
        state.bytes = db.export();
        await save(state);
        resolved.value = service.getNode(draft.nodeId)[draft.field] ?? "";
      } finally { db.close(); }
    } else {
      const state = await read();
      if (state) {
        const { db, sql } = await openLocal(state.bytes);
        try { resolved.value = new OutlinerService(sql).getNode(draft.nodeId)[draft.field] ?? ""; }
        catch { /* The node was deleted; retain its draft in the archive. */ }
        finally { db.close(); }
      }
    }
    journal.archive(id, draft.version);
    journal.end(draft.nodeId, draft.field);
    draftSaveErrors.delete(`${draft.nodeId}:${draft.field}`);
    if (!journal.hasVolatileDrafts()) journalError = undefined;
    report({ localSaveError: journalError || [...draftSaveErrors.values()][0] });
  });
  if (resolved) window.dispatchEvent(new CustomEvent("outliner-draft-resolved", { detail: resolved }));
  updateDraftStatus(); await refreshStatus(); changed(); window.dispatchEvent(new Event("outliner-sync")); schedule();
}

export async function downloadEditorDrafts() {
  const blob = encodeRecovery({ format: "openoutliner-editor-drafts-v1", drafts: journal.list(), pendingCreations: creations.list() });
  await saveLocalFile(blob, `openoutliner-editor-drafts-${Date.now()}.json`);
}

type Recovery = { format?: string; local?: Snapshot; outlineHistory?: unknown; base?: unknown; conflict?: { current?: unknown; id?: string }; backups?: unknown; editorDrafts?: unknown; pendingCreations?: unknown };
function importVersions(sql: import("../backend/shared/sql.js").SqlDatabase, recovery: Recovery, incoming: Snapshot) {
  const imported: SnapshotBackup[] = [];
  // Imported copies stay in history. Keep their grouping without ever
  // letting an archive supply an active conflict ID or a sync baseline.
  const ids = new Map<string, string>()
  const now = new Date().toISOString();
  const addVersion = (data: unknown, date: string, outlineHistory?: unknown) => {
    const parsed = parseNativeArchive(sql, { format: "openoutliner-recovery-v1", local: data, outlineHistory });
    imported.push({ date, data: parsed.local, outlineHistory: parsed.outlineHistory });
  };
  if (recovery.backups !== undefined) {
    if (!Array.isArray(recovery.backups)) throw new Error("备份历史格式无效。");
    for (const entry of recovery.backups) {
      if (!entry || typeof entry.date !== "string") throw new Error("备份历史格式无效。");
      addVersion(entry.data, entry.date, entry.outlineHistory);
      const info = entry.conflict
      if (info !== undefined) {
        if (!info || typeof info.id !== "string" || !["local", "cloud", "later"].includes(info.side) ||
            !Array.isArray(info.reasons) || !info.reasons.every((reason: unknown) => typeof reason === "string")) {
          throw new Error("冲突记录格式无效。")
        }
        if (!ids.has(info.id)) ids.set(info.id, crypto.randomUUID())
        imported.at(-1)!.conflict = { id: ids.get(info.id)!, side: info.side, reasons: info.reasons }
      }
    }
  }
  if (recovery.base && changesBetween(incoming, parseNativeArchive(sql, { format: "openoutliner-recovery-v1", local: recovery.base }).local).length) {
    addVersion(recovery.base, now);
  }
  if (recovery.conflict?.current) {
    const id = recovery.conflict.id && ids.get(recovery.conflict.id)
    const captured = id && imported.find(item => item.conflict?.id === id && item.conflict.side === "cloud")
    const data = parseNativeArchive(sql, { format: "openoutliner-recovery-v1", local: recovery.conflict.current }).local
    if (!captured || changesBetween(captured.data, data).length) imported.push({ date: now, data })
  }
  return imported;
}

export async function restoreRecovery(file: File, confirmRestore: (summary: string) => boolean) {
  const recovery = await decodeRecovery(file) as Recovery | null;
  if (!recovery || recovery.format !== "openoutliner-recovery-v1" || !recovery.local) throw new Error("请选择 OpenOutliner 恢复备份文件。");
  const drafts = parseDraftBackup(recovery.editorDrafts);
  const intents = parseCreationBackup(recovery.pendingCreations);
  await flushAllNodeDrafts();
  const restored = await locked(async () => {
    const state = await read();
    if (!state) throw new Error("请先完成首次同步，再导入恢复备份。");
    const { db, sql } = await openLocal(state.bytes);
    try {
      const previous = exportNativeArchive(sql), archive = parseNativeArchive(sql, recovery), incoming = archive.local;
      const removedSystemWorkspaces = removedSystemWorkspaceNames(previous.local, incoming)
      if (removedSystemWorkspaces.length) {
        throw new Error(`此备份缺少系统工作区（${removedSystemWorkspaces.join("、")}）。请选择包含这些工作区的完整恢复备份。`)
      }
      const activeCount = (data: Snapshot) => data.nodes.filter(row => row.parent_id !== null && row.deleted_at === null).length;
      const summary = `全量恢复将替换本机全部工作区（${previous.local.workspaces.length} → ${incoming.workspaces.length}）、有效大纲（${activeCount(previous.local)} → ${activeCount(incoming)}）。\n恢复后可能将修改或删除同步到其他设备。当前数据会保留在历史备份中。确认继续？`;
      if (!confirmRestore(summary)) return false;
      // Preserve the imported recovery versions without making an old base
      // the current sync acknowledgement. Invalid attachments fail before writes.
      const imported = importVersions(sql, recovery, incoming);
      const now = new Date().toISOString();
      state.restoreKeys = restorationKeys(state.base, incoming)
      restoreNativeArchive(sql, archive);
      state.backups.push(...imported.filter(copy => !copy.conflict), { date: now, data: previous.local, outlineHistory: previous.outlineHistory });
      state.bytes = db.export();
      const restoreId = drafts.length || intents.length ? crypto.randomUUID() : undefined;
      try {
        if (restoreId) {
          // Readers ignore staged journal entries until the dataset and batch marker commit together.
          journal.restore(drafts, restoreId);
          creations.restore(intents, restoreId);
        }
        await save(state, restoreId, imported);
      } catch (error) {
        if (restoreId) {
          try { journal.discardRestore(restoreId); } catch { /* Uncommitted entries remain invisible. */ }
          try { creations.discardRestore(restoreId); } catch { /* Uncommitted entries remain invisible. */ }
        }
        throw error;
      }
      return true;
    } finally { db.close(); }
  });
  if (restored) {
    changed();
    window.dispatchEvent(new Event("outliner-sync"));
    schedule();
    await refreshStatus().catch(error => report({ error: error instanceof Error ? error.message : "无法读取本机数据库。" }));
  }
}

export async function recoveryVersions(): Promise<string[]> {
  return (await locked(read))?.backups.map(backup => backup.date) ?? [];
}
export async function downloadBackup(index: number, expectedDate: string) {
  const state = await locked(read), backup = state?.backups[index];
  if (!backup || backup.date !== expectedDate) throw new Error("备份列表已更新，请重新打开备份面板后选择版本。");
  const blob = encodeRecovery({ format: "openoutliner-recovery-v1", local: backup.data, outlineHistory: backup.outlineHistory });
  await saveLocalFile(blob, `openoutliner-backup-${index + 1}.json`);
}

export async function restoreConflictItems(info: ConflictCopy["conflict"], picks: ReadonlySet<string>) {
  await flushAllNodeDrafts()
  await locked(async () => {
    assertActive()
    const state = await read()
    if (!state || state.detached || state.conflict) throw new Error("请先处理当前同步冲突。")
    const copy = await readCopy(await store(), info)
    if (!copy || !picks.size) throw new Error("请选择可恢复的记录。")
    const { db, sql } = await openLocal(state.bytes)
    try {
      const archive = exportNativeArchive(sql)
      const target = restoreSelected(copy.data, archive.local, picks)
      if (!changesBetween(archive.local, target).length) throw new Error("所选内容已存在，未覆盖当前版本。")
      state.restoreKeys = [...new Set([...(state.restoreKeys ?? []), ...restorationKeys(archive.local, target)])]
      replaceSnapshot(sql, target)
      state.bytes = db.export()
      state.backups.push({ date: new Date().toISOString(), data: archive.local, outlineHistory: archive.outlineHistory })
      await save(state)
    } finally { db.close() }
  })
  await refreshStatus()
  changed()
  window.dispatchEvent(new Event("outliner-sync"))
  schedule()
}

export async function downloadConflictCopy(info: ConflictCopy["conflict"] & { date: string }) {
  const copy = await locked(async () => readCopy(await store(), info))
  if (!copy || copy.date !== info.date) throw new Error("未找到此版本，请刷新冲突记录。")
  const blob = encodeRecovery({ format: "openoutliner-recovery-v1", local: copy.data, outlineHistory: copy.outlineHistory })
  await saveLocalFile(blob, `openoutliner-conflict-${info.id}-${info.side}.json`)
}

/** Called only after the editor/structural-operation barriers have completed. */
export async function prepareForAppUpdate(): Promise<void> {
  const deadline = Date.now() + 10000;
  // Also cover writes outside the outline editor (calendar, tags and workspaces).
  while (pendingLocalWrites) {
    if (Date.now() > deadline) throw new Error("仍有本机操作未完成，请完成保存后再更新。");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await flushAllNodeDrafts();
  await locked(async () => {
    const state = await read();
    if (!state) throw new Error("尚未完成本机保存，请先完成首次同步。");
    if (status.localSaveError || journal.hasVolatileDrafts() || creations.hasVolatileEntries()) throw new Error("本机保存尚未成功，暂不切换版本；请先下载草稿并处理保存错误。");
    if (creations.list().some(intent => intent.owner === creations.owner)) throw new Error("请先保存或恢复待创建大纲，再更新应用。");
    if (journal.list().some(draft => draft.owner === journal.owner && !draft.archived)) throw new Error("请先处理当前页面的编辑草稿，再更新应用。");
  });
}

// Emergency recovery never calls synchronize(): even authentication and downloads
// must work when opening the active IndexedDB database fails.
export async function pullRecovery(): Promise<FullEnvelope | undefined> {
  const response = await network("GET", undefined, undefined, false).catch(() => {
    throw new Error("连接云端失败，请检查网络或选择本机 JSON 备份。");
  });
  if (response.status === 401) return;
  if (!response.ok) throw new Error(`云端暂不可用 (${response.status})。`);
  const full: FullEnvelope = await response.json();
  if (full?.version !== 1 || !full.data?.workspaces?.length ||
      await digestSnapshot(canonicalSnapshot(full.data)) !== full.revision) {
    throw new Error("云端快照为空或校验失败，已取消恢复。");
  }
  validateTrees(full.data);
  return full;
}

export function describeSnapshot(data: Snapshot) {
  const count = data.nodes.filter(row => row.parent_id !== null && row.deleted_at === null).length;
  return `${data.workspaces.length} 个工作区，${count} 条有效大纲`;
}

export async function compareRecovery() {
  const remote = await pullRecovery();
  if (!remote) { report({ needsLogin: true }); return; }
  await locked(async () => {
    const state = await read();
    if (!state?.detached || state.conflict) return;
    const { db, sql } = await openLocal(state.bytes);
    try {
      const local = snapshot(sql);
      // Also validate constraints with the same schema before presenting a choice.
      replaceSnapshot(sql, remote.data);
      await captureConflict(state, remote.data, [
        `本机：${describeSnapshot(local)}。云端：${describeSnapshot(remote.data)}。选择本机可能会删除其他设备上的数据。`
      ]);
    } finally { db.close(); }
  });
  await refreshStatus();
  changed();
}

export async function rescueHistory() {
  const state = await locked(async () => withHistory((await readRecords<Saved>(await store())).state));
  if (!state?.base) throw new Error("没有可读取的历史版本。");
  const blob = encodeRecovery({ format: "openoutliner-recovery-v1", local: state.base,
    backups: state.backups, conflict: state.conflict });
  await saveLocalFile(blob, "openoutliner-history.json");
}

export async function rescueLocal() {
  const state = await locked(async () => withHistory((await readRecords<Saved>(await store())).state));
  if (!state?.bytes) throw new Error("未读到原始数据，请尝试单独导出草稿。");
  try {
    const { db, sql } = await openLocal(state.bytes);
    try {
      checkLocal(sql);
      return saveLocalFile(encodeRecovery({ ...exportNativeArchive(sql), backups: state.backups, base: state.base,
        conflict: state.conflict, editorDrafts: journal.list(), pendingCreations: creations.list() }), "openoutliner-rescued.json");
    } finally { db.close(); }
  } catch {
    // Preserve even unreadable SQLite bytes for manual salvage.
    await saveLocalFile(new Blob([new Uint8Array(state.bytes)]), "openoutliner-damaged.sqlite");
  }
}

export async function rebuild(source: File | FullEnvelope) {
  const remote = source instanceof File ? undefined : source;
  const input: Recovery = source instanceof File ? await decodeRecovery(source) as Recovery
    : { format: "openoutliner-recovery-v1", local: source.data };
  const { db, sql } = await openLocal();
  let state: Saved;
  try {
    restoreNativeArchive(sql, input);
    const local = snapshot(sql);
    checkLocal(sql);
    if (!local.workspaces.length) throw new Error("恢复数据中没有工作区。");
    if (remote && await digestSnapshot(canonicalSnapshot(local)) !== remote.revision) {
      throw new Error("恢复后的数据与云端版本不一致。");
    }
    state = { bytes: db.export(), schemaVersion: SCHEMA_VERSION, base: local,
      revision: remote?.revision ?? "", detached: !remote, backups: importVersions(sql, input, local) };
  } finally { db.close(); }
  const drafts = parseDraftBackup(input.editorDrafts);
  const intents = parseCreationBackup(input.pendingCreations);
  const restoreId = drafts.length || intents.length ? crypto.randomUUID() : undefined;
  const summary = remote ? "从云端恢复" : "从 JSON 恢复，自动同步将暂停";
  if (!window.confirm(`${summary}：${describeSnapshot(state.base)}。\n请关闭其他窗口。将切换到新副本并保留原库，未同步的修改可能不在新副本中。确认继续？`)) return;
  if (!navigator.locks || !journal || !creations) throw new Error("本机存储不可用，请使用支持安全存储的浏览器。");
  await navigator.locks.request("openoutliner-sync", { ifAvailable: true }, async lock => {
    if (!lock) throw new Error("其他窗口正在同步，请关闭后重试。");
    await locked(async () => {
      assertActive();
      const name = defaultStore + "-" + crypto.randomUUID();
      const target = await openStore(name);
      const markers = [...committedRestores];
      if (restoreId) markers.push(restoreId);
      try {
        await transaction(target, "readwrite", records => {
          appendCopies(records, state.backups)
          records.add({ ...state, backups: state.backups.filter(copy => !copy.conflict) }, "current");
          records.add(markers, commitsKey);
          return () => undefined;
        });
      } finally { target.close(); }
      const reopened = await openStore(name);
      try {
        const saved = await readRecords<Saved>(reopened);
        if (!saved.state?.bytes || saved.state.detached !== state.detached ||
            saved.state.revision !== state.revision || (restoreId && !saved.commits.includes(restoreId))) {
          throw new Error("新数据库回读失败。");
        }
        const copy = await openLocal(saved.state.bytes);
        try {
          checkLocal(copy.sql);
          if (changesBetween(state.base, snapshot(copy.sql)).length) throw new Error("新数据库内容不一致。");
        } finally { copy.db.close(); }
      } finally { reopened.close(); }
      try {
        if (restoreId) {
          journal.restore(drafts, restoreId);
          creations.restore(intents, restoreId);
        }
        assertActive();
        // The only commit point. Nothing above writes to or deletes the old database.
        activateStore(name);
      } catch (error) {
        if (restoreId) {
          try { journal.discardRestore(restoreId); } catch { /* Not active. */ }
          try { creations.discardRestore(restoreId); } catch { /* Not active. */ }
        }
        throw error;
      }
    });
  });
  window.location.reload();
}
