function defineSystemWorkspace<Key extends string>(key: Key, name: string, icon: string) {
  return { key, name, icon, id: `system:${key}`, rootNodeId: `system:${key}:root` }
}

export const todayWorkspace = defineSystemWorkspace("today", "Today", "sun")
export const TODAY_WORKSPACE_ID = todayWorkspace.id
export const TODAY_ROOT_NODE_ID = todayWorkspace.rootNodeId

export const systemWorkspaces = [
  defineSystemWorkspace("inbox", "Inbox", "inbox"),
  todayWorkspace,
  defineSystemWorkspace("week", "Week", "calendar-range"),
  defineSystemWorkspace("month", "Month", "calendar"),
  defineSystemWorkspace("year", "Year", "calendar-fold"),
  defineSystemWorkspace("life", "Life", "infinity")
]

export type SystemWorkspace = (typeof systemWorkspaces)[number]

export function getSystemWorkspace(id: unknown): SystemWorkspace | undefined {
  return systemWorkspaces.find(workspace => workspace.id === id)
}
