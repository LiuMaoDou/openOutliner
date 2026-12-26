import { useEffect, useState } from "react"
import type { InboxPlanningGroup, OutlineNode } from "../backend/domain/types"
import { outlineTitleLabel } from "../backend/shared/outlineTitle"
import { apiGet } from "./api"

export function InboxOverview({ search, onOpen }: {
  search: string
  onOpen: (node: Pick<OutlineNode, "workspaceId" | "id">) => void
}) {
  const [groups, setGroups] = useState<InboxPlanningGroup[] | null>(null)
  const [error, setError] = useState("")
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let version = 0
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      const request = ++version
      try {
        const next = await apiGet<InboxPlanningGroup[]>("/api/system/inbox/overview")
        if (request === version) {
          setGroups(next)
          setError("")
        }
      } catch (cause) {
        if (request === version) setError(cause instanceof Error ? cause.message : "Could not load planning lists")
      }
    }
    function refresh() {
      clearTimeout(timer)
      timer = setTimeout(load, 100)
    }
    void load()
    const events = ["outliner-data-changed", "outliner-sync", "focus"]
    events.forEach(event => window.addEventListener(event, refresh))
    return () => {
      version++
      clearTimeout(timer)
      events.forEach(event => window.removeEventListener(event, refresh))
    }
  }, [retry])

  const query = search.trim().toLowerCase()
  const visible = groups?.map(group => query && !group.name.toLowerCase().includes(query)
    ? { ...group, items: group.items.filter(item => outlineTitleLabel(item.title).toLowerCase().includes(query)) }
    : group).filter(group => !query || group.items.length > 0)
  return <section className="inboxOverview" aria-labelledby="inbox-planning-title">
    <h2 id="inbox-planning-title">Planning lists</h2>
    {error && <p role="alert">{error} <button type="button" onClick={() => setRetry(value => value + 1)}>Retry</button></p>}
    {!groups && !error && <p role="status">Loading planning lists…</p>}
    {visible?.length === 0 && <p>No matching planning items</p>}
    {visible?.map(group => <details open key={group.workspaceId + (query ? "-search" : "")}>
      <summary>{group.name} <small>{group.items.length}</small></summary>
      {group.items.length > 0 && <ul>{group.items.map(item => <li key={item.id}>
        <button type="button" style={{ paddingInlineStart: `${1 + Math.min(item.depth, 12) * .85}rem` }}
          onClick={() => onOpen({ workspaceId: group.workspaceId, id: item.id })}>
          <span className={item.done ? "inboxCompleted" : undefined}>{outlineTitleLabel(item.title)}</span>
          {item.dueDate && <time dateTime={item.dueDate}>{item.dueDate}</time>}
        </button>
      </li>)}</ul>}
    </details>)}
  </section>
}
