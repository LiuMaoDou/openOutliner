// After npm run build, run with Node 26. Only uses disposable in-memory databases.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import initSqlJs from "sql.js"
import { openDatabase } from "../dist/backend/db/database.js"
import { OutlinerService } from "../dist/backend/services/outliner.js"
import { SyncService } from "../dist/backend/services/sync.js"
import { migrate } from "../dist/backend/shared/schema.js"
import { snapshot, replaceSnapshot, changesBetween } from "../dist/backend/shared/sync.js"
import { sqlJsAdapter } from "../src/web/sqlJsAdapter.ts"
import { createOutlineSearch, fromNestedTree, getNode, searchNodeIds, updateNode } from "../src/web/flatTree.ts"

const SQL = await initSqlJs()
const count = Number(process.argv[2] ?? 10000)
assert(Number.isSafeInteger(count) && count > 0)
const native = openDatabase(":memory:")
const service = new OutlinerService(native)
const workspace = service.createWorkspace("Benchmark")
const data = snapshot(native)
const root = data.nodes[0]
let parent
for (let i = 0; i < count; i++) {
  const id = randomUUID()
  data.nodes.push({
    ...root, id, parent_id: i % 100 ? parent : root.id,
    position: i % 100 ? i % 100 - 1 : i / 100,
    title: (i % 100 ? "数学课程 " : "微积分课程 ") + i,
    body: "教学内容和课堂笔记 Lesson outline. ".repeat(4)
  })
  if (i % 100 === 0) parent = id
}
data.nodes.sort((a, b) => a.id.localeCompare(b.id))

function timed(fn) {
  const start = performance.now()
  fn()
  return performance.now() - start
}
function compare(name, before, after, runs) {
  const samples = [[], []]
  for (let i = 0; i < runs; i++) {
    for (const which of i % 2 ? [1, 0] : [0, 1]) samples[which].push(which ? after() : before())
  }
  const [a, b] = samples.map(values => values.sort((x, y) => x - y)[Math.floor(runs / 2)])
  console.log(JSON.stringify({ name, count, runs, baselineMs: a, optimizedMs: b, speedup: a / b }))
}

function restore(indexed) {
  const db = new SQL.Database()
  try {
    db.run("PRAGMA foreign_keys=ON")
    const sql = sqlJsAdapter(db)
    migrate(sql)
    if (!indexed) sql.exec("DROP INDEX idx_nodes_parent")
    const elapsed = timed(() => replaceSnapshot(sql, data))
    assert.deepEqual(changesBetween(data, snapshot(sql)), [])
    assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(), [])
    return elapsed
  } finally { db.close() }
}

try {
  compare("sql.js restore without/with parent index", () => restore(false), () => restore(true), 3)
  replaceSnapshot(native, data)
  const sync = new SyncService(native)
  const { revision } = sync.pullIncremental()
  const poll = cached => {
    let response
    const elapsed = timed(() => {
      response = cached ? sync.pullIncremental(revision) : sync.incremental(sync.pull(), revision)
    })
    assert.deepEqual(response, { version: 2, revision, baseRevision: revision, changes: [] })
    return elapsed
  }
  compare("server unchanged incremental poll", () => poll(false), () => poll(true), 7)

  const { state } = fromNestedTree(service.getTree(workspace.rootNodeId))
  const target = state.nodes[state.rootId].childIds[0]
  function edit(incremental) {
    let current = state
    const elapsed = timed(() => {
      for (let i = 0; i < 8; i++) {
        const title = "连续输入数学笔记".slice(0, i + 1)
        current = incremental ? updateNode(current, target, { title }) : {
          ...current, nodes: { ...current.nodes, [target]: { ...current.nodes[target], title } }
        }
      }
    })
    assert.equal(getNode(current, target).title, "连续输入数学笔记")
    assert.equal(getNode(current, state.rootId), getNode(state, state.rootId))
    return elapsed
  }
  compare("eight single-node state updates", () => edit(false), () => edit(true), 11)
  const cache = new WeakMap()
  const search = createOutlineSearch()
  const prefix = "微积分"
  const query = prefix + "课程"
  const expected = searchNodeIds(state, query, cache)
  function refine(incremental) {
    const find = incremental ? search : (tree, text) => searchNodeIds(tree, text, cache)
    find(state, prefix)
    let result
    const elapsed = timed(() => { result = find(state, query) })
    assert.deepEqual(result, expected)
    return elapsed
  }
  compare("refine selective Chinese query", () => refine(false), () => refine(true), 21)
} finally { native.close() }
