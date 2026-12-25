import { useRef, useState } from "react";
import { Database, FileDown, RefreshCw, Upload } from "lucide-react";
import type { FullEnvelope } from "../backend/shared/syncProtocol";
import { authenticate, describeSnapshot, downloadEditorDrafts, pullRecovery, rebuild, rescueHistory, rescueLocal, type SyncStatus } from "./offline";
import { encodeRecovery } from "./recoveryFile";
import { saveLocalFile } from "./saveFile";
import { diagnose, StorageFailure } from "./storageHealth";
import "./databaseRecovery.css";

export function DatabaseRecoveryPanel({ status }: { status: SyncStatus }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [remote, setRemote] = useState<FullEnvelope>();
  const [login, setLogin] = useState(false);
  const [password, setPassword] = useState("");
  const drafts = (status.drafts ?? 0) + (status.archivedDrafts ?? 0) + (status.pendingCreations ?? 0);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try { await action(); }
    catch (error) {
      if (error instanceof StorageFailure) {
        const { advice, detail } = diagnose(error);
        setMessage(advice + " " + detail);
      } else setMessage(error instanceof Error ? error.message : "操作失败，请重试。");
    } finally { setBusy(false); }
  }
  async function checkCloud() {
    const result = await pullRecovery();
    setRemote(result);
    setLogin(!result);
  }
  return <main className="databaseRecovery">
    <section aria-labelledby="recovery-title">
      <strong><Database size={18} /> OpenOutliner</strong>
      <h1 id="recovery-title">无法读取本机数据</h1>
      <p role="alert">{status.failure?.advice}</p>
      <p>已暂停自动同步。未同步的修改可能只在原库中，请勿清除网站数据。</p>
      <fieldset disabled={busy} aria-busy={busy}>
        <button onClick={() => location.reload()}><RefreshCw size={16} />重新尝试打开</button>
        <h2>先保留可读取的内容</h2>
        <button onClick={() => void run(rescueLocal)}><FileDown size={16} />导出本机数据或原始 SQLite 文件</button>
        <button onClick={() => void run(rescueHistory)}><FileDown size={16} />导出本机基准和历史版本</button>
        <button disabled={!drafts} onClick={() => void run(downloadEditorDrafts)}>
          <FileDown size={16} />导出可读草稿和待创建大纲（{drafts}）</button>
        <h2>恢复到新副本</h2>
        <p>恢复前会显示数据量并请求确认。新副本通过校验后才会启用，原库将保留。</p>
        {!remote && !login && <button className="recoveryPrimary" onClick={() => void run(checkCloud)}>检查云端数据</button>}
        {login && <form onSubmit={event => {
          event.preventDefault();
          void run(async () => { await authenticate(password); setPassword(""); await checkCloud(); });
        }}>
          <input type="password" aria-label="访问密码" placeholder="访问密码" autoComplete="current-password"
            value={password} onChange={event => setPassword(event.target.value)} />
          <button disabled={!password}>登录并检查云端</button>
        </form>}
        {remote && <>
          <p>云端可用 · {describeSnapshot(remote.data)}</p>
          <button className="recoveryPrimary" onClick={() => void run(() => rebuild(remote))}>从云端重建本机数据库</button>
          <button onClick={() => void run(() => saveLocalFile(encodeRecovery({
            format: "openoutliner-recovery-v1", local: remote.data
          }), "openoutliner-cloud.json"))}><FileDown size={16} />下载云端备份</button>
        </>}
        <button onClick={() => input.current?.click()}><Upload size={16} />从 JSON 备份恢复</button>
        <input hidden ref={input} type="file" aria-label="选择 JSON 备份" accept=".json,application/json" onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void run(() => rebuild(file));
        }} />
      </fieldset>
      {busy && <p role="status">正在处理，请稍候…</p>}
      {message && <p role="alert">{message}</p>}
      <details><summary>诊断信息</summary><p>{status.failure?.detail}</p></details>
    </section>
  </main>;
}
