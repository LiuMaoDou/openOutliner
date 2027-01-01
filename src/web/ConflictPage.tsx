import { Archive, Check, CircleCheck, Download, GitCompareArrows, RefreshCw } from "lucide-react"
import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { changesBetween, type Row, type Snapshot } from "../backend/shared/sync.js"
import { deletionPlan, recoveryItems, type RecoveryItem } from "./deletionReview"
import { reviewFields, textFields, type Review, type Side } from "./conflictReview"
import { archivedEditorDrafts, conflictRecords, downloadConflictCopy, downloadRecovery, getSyncStatus,
  resolveConflict, resolveEditorDraft, restoreConflictItems, subscribeSync, synchronize } from "./offline"
import "./conflicts.css"

type Records = Awaited<ReturnType<typeof conflictRecords>>
type Copy = Records["copies"][number]
type Action = (run: () => Promise<void>, message?: string) => void
const sideLabel = { local: "本机", cloud: "云端", later: "处理前的本机" }

function pendingCount() {
  const status = getSyncStatus()
  return Number(!!status.conflict) + (status.draftConflicts?.length ?? 0)
}

export function ConflictTab({ compact, active, onOpen }: { compact: boolean; active: boolean; onOpen: () => void }) {
  const count = useSyncExternalStore(subscribeSync, pendingCount)
  return <button type="button" className={`systemWorkspaceItem conflictTab${active ? " active" : ""}`}
    aria-label="冲突记录" title={count ? `冲突记录 · ${count} 项待处理` : "冲突记录"}
    aria-current={active ? "page" : undefined} onClick={onOpen}>
    <span className="workspaceIcon"><GitCompareArrows size={15} aria-hidden="true" /></span>
    {!compact && <span className="workspaceItemTitle">冲突记录</span>}
    {!!count && <small className="systemWorkspaceCount">{count}</small>}
  </button>
}

function Versions({ local, cloud, draft = false }: { local: string; cloud: string; draft?: boolean }) {
  return <div className="conflictPair">
    <div><strong>{draft ? "编辑草稿" : "本机"}</strong><pre>{local || "（空内容）"}</pre></div>
    <div><strong>{draft ? "当前内容" : "云端"}</strong><pre>{cloud || "（空内容）"}</pre></div>
  </div>
}

function versionText(row: Row | null, other: Row | null) {
  if (!row) return "无此记录"
  const fields: Record<string, string> = { ...textFields, name: "名称", deleted_at: "删除时间", parent_id: "父节点",
    workspace_id: "工作区", due_date: "日期", position: "位置", done: "已完成", updated_at: "修改时间" }
  const keys = Object.keys(row).filter(key => !other || row[key] !== other[key])
  return keys.map(key => {
    const value = row[key]
    const text = value === null ? "（无）" : value === "" ? "（空内容）" : String(value)
    return `${fields[key] ?? key}　${text}`
  }).join("\n")
}

// Only compute a snapshot comparison when it is opened. Keep large restores
// navigable without rendering every changed node at once.
function Differences({ local, cloud }: { local: Snapshot; cloud: Snapshot }) {
  const [open, setOpen] = useState(false)
  const [limit, setLimit] = useState(10)
  const changes = useMemo(() => open ? changesBetween(local, cloud) : [], [open, local, cloud])
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>查看全部差异{open && ` · ${changes.length} 条`}</summary>
    {changes.slice(0, limit).map(({ table, key, before, after }) => <div key={table + key} className="conflictDiff">
      <b>{String(before?.title || after?.title || before?.name || after?.name || key)}</b>
      <small>{table} · {key}</small>
      <Versions local={versionText(before, after)} cloud={versionText(after, before)} />
    </div>)}
    {limit < changes.length && <button onClick={() => setLimit(limit + 10)}>显示更多差异</button>}
  </details>
}

function Downloads({ copies, act }: { copies: Copy[]; act: Action }) {
  return <div className="conflictActions">{copies.map(copy =>
    <button key={copy.side} onClick={() => act(() => downloadConflictCopy(copy))}>
      <Download size={14} />下载{sideLabel[copy.side]}版本
    </button>)}</div>
}

function SelectItems({ items, pending, onApply }: {
  items: RecoveryItem[]; pending?: boolean; onApply: (selected: Set<string>) => void
}) {
  const [selected, setSelected] = useState(new Set<string>())
  const [limit, setLimit] = useState(30)
  return <div className="recoveryItems">
    <p>恢复节点时会一并补齐缺失的上级。已移到其他工作区的内容会留在原处。</p>
    {items.slice(0, limit).map(item => <label key={item.key}>
      <input type="checkbox" checked={selected.has(item.key)} onChange={event => {
        const next = new Set(selected)
        if (event.target.checked) next.add(item.key)
        else next.delete(item.key)
        setSelected(next)
      }} />{item.label}
    </label>)}
    {items.length > limit && <button onClick={() => setLimit(limit + 30)}>显示更多</button>}
    <button className="conflictPrimary" disabled={!pending && !selected.size} onClick={() => onApply(selected)}>
      {pending ? "合并并保留所选" : "恢复所选"} · {selected.size}/{items.length}
    </button>
  </div>
}

function HistoryItems({ copy, other, act }: { copy: Copy; other: Copy; act: Action }) {
  const [open, setOpen] = useState(false)
  const items = useMemo(() => open ? recoveryItems(copy.data, other.data) : [], [open, copy, other])
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>从{sideLabel[copy.side]}版本逐项恢复</summary>
    {!items.length ? <p>没有可单独恢复的缺失项。已移入回收站的节点可在回收站恢复。</p> :
      <SelectItems items={items} onApply={picks => {
        if (window.confirm("补回所选的缺失项并同步到其他设备？已存在的内容不会被覆盖。")) {
          act(() => restoreConflictItems(copy, picks), "已恢复缺失项并保存恢复前的备份。")
        }
      }} />}
  </details>
}

function ReviewCard({ review, copies, act }: { review: Review; copies: Copy[]; act: Action }) {
  const fields = useMemo(() => reviewFields(review), [review])
  const plan = useMemo(() => !fields.length && deletionPlan(review), [review, fields])
  const [picks, setPicks] = useState(new Map<string, Side>())
  const resolveAll = (side: Side) => {
    const warning = side === "local" ? "可能覆盖或删除其他设备的修改" : "本机未上传的修改将只保留在备份中"
    if (window.confirm(`采用整套${sideLabel[side]}数据，${warning}。确认已核对两个版本？`)) {
      act(() => resolveConflict(review, side), "已保留双方版本，可在历史记录中查看。")
    }
  }
  return <article>
    <h2>同步冲突 <small>已暂停同步</small></h2>
    {fields.length > 0 ? <>
      <p>逐项选择要使用的内容。其他改动会一起合并，两个原始版本都会保留。</p>
      {fields.map(item => <div className="conflictField" key={item.key}>
        <h3>{item.name} · {textFields[item.field]}</h3>
        <details><summary>上次同步的内容</summary><pre>{item.base || "（空内容）"}</pre></details>
        <div className="conflictPair">{(["local", "cloud"] as const).map(side =>
          <div key={side} className={picks.get(item.key) === side ? "chosen" : ""}>
            <strong>{sideLabel[side]}</strong><pre>{item[side] || "（空内容）"}</pre>
            <button aria-pressed={picks.get(item.key) === side}
              onClick={() => setPicks(new Map(picks).set(item.key, side))}>
              {picks.get(item.key) === side && <Check size={14} />}选用{sideLabel[side]}
            </button>
          </div>)}</div>
      </div>)}
      <button className="conflictPrimary" disabled={picks.size !== fields.length}
        onClick={() => act(() => resolveConflict(review, picks), "已合并并保留双方版本，可在历史记录中查看。")}>
        合并并保留双方版本 · {picks.size}/{fields.length}
      </button>
    </> : <>
      {plan ? <>
        <p>{sideLabel[plan.side]}版本中有以下内容，另一端已删除或缺失。勾选要保留的项目，其他改动会一起合并。</p>
        <SelectItems items={plan.items} pending onApply={restore => {
          if (window.confirm("保留勾选的内容及必要的上级，其余缺失项保持删除状态。双方原始版本会保存在历史记录中。确认合并并同步？")) {
            act(() => resolveConflict(review, { restore }), "已合并，双方版本均保存在历史记录中。")
          }
        }} />
      </> : <p>此冲突需要核对整套数据。可先下载双方版本，稍后再处理。</p>}
      <ul>{review.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
    </>}
    <Differences local={review.local} cloud={review.cloud} />
    {!!copies.length && <p>冲突发生时的快照 · {new Date(copies[0].date).toLocaleString()}</p>}
    <Downloads copies={copies} act={act} />
    <details className="conflictWarning">
      <summary>改用整套版本</summary>
      <p>这会替换全部工作区，包括没有冲突的改动。两个版本仍会保留在本机。</p>
      <div className="conflictActions">
        <button onClick={() => resolveAll("cloud")}>采用云端，备份本机</button>
        <button onClick={() => resolveAll("local")}>采用本机，备份云端</button>
      </div>
    </details>
  </article>
}

export function ConflictPage() {
  const status = useSyncExternalStore(subscribeSync, getSyncStatus)
  const [history, setHistory] = useState(false)
  const [records, setRecords] = useState<Records>()
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const active = !!status.conflict

  useEffect(() => {
    let cancelled = false
    setRecords(undefined)
    conflictRecords().then(next => {
      if (!cancelled) setRecords(next)
    }).catch(reason => { if (!cancelled) setError(String(reason)) })
    return () => { cancelled = true }
  }, [refresh, active, status.conflictId])

  const act: Action = async (run, success) => {
    setBusy(true)
    setError("")
    setMessage("")
    try {
      await run()
      if (success) {
        setMessage(success)
        setRefresh(value => value + 1)
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally { setBusy(false) }
  }
  const archived = status.archivedDrafts ? archivedEditorDrafts().filter(draft => draft.conflict) : []
  const drafts = history ? archived : status.draftConflicts ?? []
  const groups = new Map<string, Copy[]>()
  for (const copy of records?.copies ?? []) {
    if (copy.id === records?.review?.id) continue
    if (!groups.has(copy.id)) groups.set(copy.id, [])
    groups.get(copy.id)!.push(copy)
  }
  const count = pendingCount(), kept = groups.size + archived.length
  return <section className="conflictPage" aria-label="冲突记录">
    <div className="conflictBody">
      <header>
        <h1>冲突记录</h1>
        <div className="conflictActions">
          <button disabled={busy} onClick={() => act(async () => {
            if (status.canRecheckDeletions) {
              await synchronize("reconnect")
              const latest = getSyncStatus()
              if (latest.needsLogin) setError("请先登录，再核对云端删除记录。")
              else if (latest.error) setError(latest.error)
              else if (latest.conflict) setMessage("尚未能安全合并，请核对缺失项和本机修改。双方版本均已保留。")
            }
            setRefresh(value => value + 1)
          })} aria-label="刷新冲突记录" title={status.canRecheckDeletions ? "重新核对云端删除记录并同步" : "刷新冲突记录"}>
            <RefreshCw size={15} />
          </button>
          <button disabled={busy} onClick={() => act(downloadRecovery)}><Download size={15} />下载完整备份</button>
        </div>
      </header>
      <p>记录仅保存在此设备，不会自动清理。清除应用数据或更换设备前，请下载备份。</p>
      <nav aria-label="冲突状态">
        <button aria-pressed={!history} onClick={() => setHistory(false)}>待处理 · {count}</button>
        <button aria-pressed={history} onClick={() => setHistory(true)}>历史记录 · {kept}</button>
      </nav>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      <fieldset disabled={busy} aria-label={history ? "已保留的版本" : "待处理的冲突"}>
        {!records && !error && <p>正在读取本机记录…</p>}
        {records && !(history ? kept : count) && <div className="conflictEmpty">
          {history ? <Archive /> : <CircleCheck />}
          {history ? "暂无历史记录" : "没有待处理的冲突"}
        </div>}
        {!history && records?.review && <ReviewCard review={records.review} act={act}
          copies={records.copies.filter(copy => copy.id === records.review?.id)} />}
        {history && [...groups.entries()].reverse().map(([id, copies]) => {
          const local = copies.find(copy => copy.side === "local")
          const cloud = copies.find(copy => copy.side === "cloud")
          const later = copies.find(copy => copy.side === "later")
          return <article key={id}>
            <h2>同步冲突 <small>{new Date(copies[0].date).toLocaleString()}</small></h2>
            <p>{copies[0].reasons[0]?.startsWith("云端快照缺少本机已有的")
              ? "云端有缺失项。同步前的双方版本已保留，可按需恢复。" : copies[0].reasons.join(" · ")}</p>
            {later && <p>暂停同步期间本机仍有编辑，另存了一份处理前的本机版本。</p>}
            {local && cloud && !active && <>
              {later && <HistoryItems copy={later} other={cloud} act={act} />}
              <HistoryItems copy={local} other={cloud} act={act} />
              <HistoryItems copy={cloud} other={local} act={act} />
            </>}
            {local && cloud && <Differences local={local.data} cloud={cloud.data} />}
            <Downloads copies={copies} act={act} />
          </article>
        })}
        {drafts.map(draft => <article key={draft.id}>
          <h2>编辑冲突 · {textFields[draft.field]} <small>{new Date(draft.updatedAt).toLocaleString()}</small></h2>
          <p>{draft.conflict?.message}</p>
          <Versions draft local={draft.value} cloud={draft.conflict?.current ?? "节点已删除"} />
          {!history && <div className="conflictActions">
            {draft.conflict?.current !== null && <button onClick={() =>
              act(() => resolveEditorDraft(draft.id, "draft", draft.version), "已采用草稿，原内容已保留。")}>采用此草稿</button>}
            <button onClick={() => act(() => resolveEditorDraft(draft.id, "current", draft.version), "草稿已归档。")}>保留当前，归档草稿</button>
          </div>}
        </article>)}
      </fieldset>
    </div>
  </section>
}
