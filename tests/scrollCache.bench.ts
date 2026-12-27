// npx vitest bench --run tests/scrollCache.bench.ts
// Isolates the preview and worker costs. Use browser_scroll.py for frame times.
import { renderToStaticMarkup } from "react-dom/server"
import { bench, describe } from "vitest"
import type { Snapshot } from "../src/backend/shared/sync"
import { canonicalSnapshot } from "../src/backend/shared/syncProtocol"
import { databaseTasks, digestSnapshot } from "../src/web/databaseTasks"
import { createTitlePreview } from "../src/web/titlePreview"

const timing = { time: 2500, warmupTime: 500 }
const titles = Array.from({ length: 64 }, (_, i) =>
  `第 ${i} 讲：[**微积分**](https://example.org/${i}) 和 ==课后练习==`)
const preview = createTitlePreview()
function renderWindow(render: typeof preview) {
  for (const title of titles) renderToStaticMarkup(render(title))
}

describe("64 formatted titles including conversion to static markup", () => {
  bench("first visit", () => renderWindow(createTitlePreview()), timing)
  bench("revisit", () => renderWindow(preview), timing)
})

async function sample(id: string) {
  const data: Snapshot = {
    nodes: Array.from({ length: 2400 }, (_, i) => ({
      id: String(i), workspace_id: id, title: titles[i % titles.length], body: "Lecture notes. ".repeat(12)
    })),
    workspaces: [{ id }], workspace_folders: [], tags: [], node_tags: [], field_definitions: [], field_values: []
  }
  const revision = await digestSnapshot(canonicalSnapshot(data))
  const packed = new Blob([JSON.stringify(data)])
  const delta = { version: 2 as const, changes: [], revision, baseRevision: revision }
  return () => databaseTasks.decode(delta, new Blob([packed]), revision)
}

const left = await sample("left")
const right = await sample("right")
let alternate = false
describe("verified empty delta, 2400 notes", () => {
  bench("alternating baselines", async () => {
    alternate = !alternate
    await (alternate ? left : right)()
  }, timing)
  bench("same baseline", async () => { await left() }, timing)
})
