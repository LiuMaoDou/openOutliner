import { parseHead, readBlocks, type Head } from "./databaseBlocks";
export const defaultStore = "openoutliner-offline-v1";
export const activeKey = "openoutliner-active-store";
export const commitsKey = "committed-restores";
const timeout = 12_000;

export class StorageFailure extends Error {
  constructor(readonly stage: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export function diagnose(error: unknown) {
  const stage = error instanceof StorageFailure ? error.stage : "初始化本机数据";
  const cause = error instanceof StorageFailure ? error.cause : error;
  const name = cause instanceof Error ? cause.name : "Error";
  const message = cause instanceof Error ? cause.message : String(cause);
  const detail = [stage, name, message].join(" · ");
  let advice = "本机存储可能损坏或暂时不可用。请重启浏览器后重试，或在下方恢复数据。";
  if (stage === "加载 SQLite 模块") advice = "无法加载本机数据库模块。请联网刷新应用资源后重试。";
  else if (name === "SecurityError" || name === "NotAllowedError") advice = "请允许此网站使用本机存储，并通过 HTTPS 或 localhost 访问。";
  else if (name === "QuotaExceededError") advice = "本机存储空间不足。请释放磁盘空间后重试，保留本站数据。";
  else if (name === "VersionError" || /newer application|newer version|newer than this application/i.test(message)) advice = "数据版本较新。请更新应用并关闭旧版窗口后重试。";
  else if (name === "TimeoutError" || name === "BlockedError") advice = "本机存储被占用或响应超时。请关闭其他 OpenOutliner 标签页和应用窗口后重试。";
  else if (stage === "检查 SQLite" || /malformed|not a database/i.test(message)) advice = "本机 SQLite 数据未通过检查。请先导出可读数据，再选择恢复来源。";
  else if (name === "NotFoundError" || name === "InvalidStateError") advice = message;
  return { stage, detail, advice };
}

export function selectedStore() {
  const value = localStorage.getItem(activeKey);
  if (value && !/^openoutliner-offline-v1-[0-9a-f-]{36}$/.test(value)) {
    throw new DOMException("本机数据库标记异常，已暂停同步。", "InvalidStateError");
  }
  return value || defaultStore;
}

export function activateStore(name: string) {
  localStorage.setItem(activeKey, name);
}

export function openStore(name: string, options: { onClosed?: () => void; existingOnly?: boolean } = {}): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    let expired = false;
    const fail = (error: unknown) => {
      clearTimeout(timer);
      expired = true;
      reject(error);
    };
    const timer = setTimeout(() => fail(new DOMException("打开数据库超时", "TimeoutError")), timeout);
    request.onblocked = () => fail(new DOMException("等待其他窗口释放数据库", "BlockedError"));
    request.onerror = () => fail(request.error ?? new Error("无法打开本机数据库"));
    request.onupgradeneeded = () => {
      if (expired || options.existingOnly) request.transaction?.abort();
      else request.result.createObjectStore("state");
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      if (expired) { db.close(); return; }
      db.onclose = () => options.onClosed?.();
      db.onversionchange = () => { db.close(); options.onClosed?.(); };
      resolve(db);
    };
  }).catch(error => { throw new StorageFailure("打开 IndexedDB", error); });
}

// Resolve only after commit. A timeout must not leave a late write running.
export function transaction<T>(db: IDBDatabase, mode: IDBTransactionMode,
    run: (records: IDBObjectStore, abort: (error: unknown) => void) => () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction("state", mode);
    const abort = (error: unknown) => {
      clearTimeout(timer);
      try { tx.abort(); } catch { /* Already finished. */ }
      reject(error);
    };
    const timer = setTimeout(() => abort(new DOMException("本机事务超时", "TimeoutError")), timeout);
    let result: () => T;
    tx.oncomplete = () => {
      clearTimeout(timer);
      try { resolve(result()); } catch (error) { reject(error); }
    };
    tx.onabort = () => { clearTimeout(timer); reject(tx.error ?? new Error("本机事务中止")); };
    try { result = run(tx.objectStore("state"), abort); } catch (error) { abort(error); }
  }).catch(error => {
    // Keep application exceptions intact for callers coordinating mutation rollback.
    if (error instanceof Error && !(error instanceof DOMException)) throw error;
    throw new StorageFailure(mode === "readonly" ? "读取 IndexedDB" : "写入 IndexedDB", error);
  });
}

export function readRecords<T>(db: IDBDatabase, options?: {
  imageOnly?: boolean;
  knownGeneration?: string;
  resident?: Head;
  cached?: (head: Head) => Uint8Array | undefined;
}) {
  return transaction(db, "readonly", (records, abort) => {
    const current = records.get("current");
    const commits = records.get(commitsKey);
    let head: Head | undefined;
    let image: ReturnType<typeof readBlocks> | undefined;
    current.onsuccess = () => {
      try {
        head = parseHead(current.result);
        // A cloud acknowledgement can replace metadata without touching
        // the local image. Check every block version before reusing it.
        const previous = options?.resident;
        const sameImage = previous && head && previous.schemaVersion === head.schemaVersion &&
          previous.length === head.length && head.versions.every((v, i) => v === previous.versions[i]);
        if (head && !sameImage && head.generation !== options?.knownGeneration) {
          image = readBlocks(records, head, !!options?.imageOnly, options?.cached?.(head));
        }
      } catch (error) { abort(error); }
    };
    return () => ({ state: (head ? image?.() : current.result) as T | undefined, head,
      commits: Array.isArray(commits.result) ? commits.result as string[] : [] });
  });
}
