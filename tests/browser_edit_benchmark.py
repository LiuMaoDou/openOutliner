"""Run after npm run build with Python Playwright and Chromium installed.

python tests/browser_edit_benchmark.py 10000 12

Uses generated notes in an isolated loopback server. Block background sync
during timing to isolate the local commit. No timing thresholds in CI.
Set OO_COUNT_RENDERS=1 for a separate React 19 render regression check.
"""
import json
import os
import socket
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from playwright.sync_api import sync_playwright
from browser_smoke import ROOT, request


def measure(browser, base, mobile, repeats):
    with browser.new_context(viewport={'width': 390, 'height': 800} if mobile else {'width': 1440, 'height': 900},
                             is_mobile=mobile, has_touch=mobile, service_workers='block') as context:
        page = context.new_page()
        cdp = context.new_cdp_session(page)
        cdp.send('Emulation.setCPUThrottlingRate', {'rate': 2 if mobile else 1})
        if os.getenv("OO_COUNT_RENDERS"):
            # Count React commits with actual work in row editors. Keep instrumentation
            # off during timed runs, since walking the fiber tree affects latency.
            page.add_init_script('''window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
              supportsFiber: true, inject: () => 1,
              onCommitFiberUnmount() {},
              onCommitFiberRoot(_, root) {
                if (!window.sample?.target) return
                const stack = [root.current]
                while (stack.length) {
                  const fiber = stack.pop()
                  if (fiber.child && fiber.child !== fiber.alternate?.child) stack.push(fiber.child)
                  if (fiber.sibling) stack.push(fiber.sibling)
                  const props = fiber.memoizedProps
                  if (!(fiber.flags & 1) || !props?.node) continue
                  if ('menuOpen' in props && props.node.id === sample.target) sample.controls++
                  if ('selectionPosition' in props) {
                    if (props.node.id === sample.target) sample.edited++
                    // Changes in wrapping can mount new rows at a viewport edge.
                    else if (!fiber.alternate) sample.mounted++
                    else sample.unrelated++
                  }
                }
              }
            }''')
        page.goto(base)
        title = page.locator('.nodeRow .nodeTitle').nth(2)
        title.wait_for(state='attached', timeout=60000)
        page.evaluate('document.fonts.ready')
        page.evaluate("""() => new Promise(resolve => {
          navigator.locks.request('openoutliner-sync', () => new Promise(() => resolve()))
        })""")
        page.wait_for_timeout(300)
        page.evaluate("""() => {
          const put = IDBObjectStore.prototype.put
          IDBObjectStore.prototype.put = function(value, key) {
            if (this.name === 'state' && (key === 'current' || key[0] === 'sqlite-block')) {
              sample.sqliteBytes += value.bytes?.byteLength || 0
            }
            return put.apply(this, arguments)
          }
          const post = Worker.prototype.postMessage
          Worker.prototype.postMessage = function(message, ...rest) {
            if (message.task === 'storedMutation') {
              const start = performance.now()
              const onMutation = event => {
                if (event.data.id !== message.id) return
                this.removeEventListener('message', onMutation)
                sample.mutationMs = performance.now() - start
                sample.beforeWorkerMs = start - sample.last
                sample.engine = event.data.result?.engine ?? 'sqljs'
              }
              this.addEventListener('message', onMutation)
            }
            if (message.task === 'storedStatus') {
              const onStatus = event => {
                if (event.data.id !== message.id) return
                this.removeEventListener('message', onStatus)
                if (!event.data.error && sample.savedMs) sample.statusMs = performance.now() - sample.last
              }
              this.addEventListener('message', onStatus)
            }
            return post.call(this, message, ...rest)
          }
          addEventListener('blur', e => {
            if (e.target.matches?.('.nodeTitle')) sample.blur = performance.now()
          }, true)
          addEventListener('input', () => { sample.last = performance.now() }, true)
          addEventListener('input', () => sample.inputs.push(performance.now() - sample.last))
          addEventListener('outliner-draft-saved', e => {
            sample.savedMs = performance.now() - sample.last
            sample.blurToSaveMs = performance.now() - sample.blur
            sample.value = e.detail.value
          })
        }""")

        def heap():
            data = cdp.send('Runtime.getHeapUsage')
            return data['usedSize'] + data.get('backingStorageSize', 0)

        cdp.send('HeapProfiler.collectGarbage')
        initial = peak = heap()
        samples = []
        for _ in range(repeats):
            page.evaluate('window.sample = {inputs: [], sqliteBytes: 0}')
            title.evaluate('(el) => {el.focus(); el.setSelectionRange(el.value.length, el.value.length)}')
            if os.getenv("OO_COUNT_RENDERS"):
                page.wait_for_timeout(100)
                title.evaluate("""el => Object.assign(sample, {
                  target: el.closest('.nodeRow').dataset.nodeId, edited: 0, unrelated: 0, mounted: 0, controls: 0
                })""")
            for char in '连续输入数学笔记':
                page.keyboard.insert_text(char)
            title.blur()
            page.wait_for_function('sample.statusMs > 0', timeout=30000)
            peak = max(peak, heap())
            if os.getenv("OO_COUNT_RENDERS"):
                page.wait_for_timeout(100)
            sample = page.evaluate('sample')
            assert sample['value'] == title.input_value() and len(sample['inputs']) == 8
            if os.getenv("OO_COUNT_RENDERS"):
                assert sample['edited'] >= 8 and sample['unrelated'] == 0, sample
                # Controls receive the new committed node once, not on each key.
                assert sample['controls'] == 1, sample
            samples.append(sample)
            page.evaluate("navigator.locks.request('openoutliner-data', () => {})")
            page.wait_for_timeout(80)
        metrics = {key: round(statistics.median(s[key] for s in samples), 2)
                   for key in ['sqliteBytes', 'savedMs', 'blurToSaveMs', 'statusMs', 'mutationMs',
                               'beforeWorkerMs', 'edited', 'unrelated', 'mounted', 'controls'] if key in samples[0]}
        # Sampled main isolate only. Excludes Worker/WASM, GPU and browser memory.
        print(json.dumps(dict(mobile=mobile, repeats=repeats, **metrics,
                              opfsCommits=sum(s.get('engine') == 'opfs' for s in samples),
                              inputMs=round(statistics.median(t for s in samples for t in s['inputs']), 3),
                              pageHeapGrowthMiB=round((peak - initial) / 2**20, 2))), flush=True)


def run(count, repeats):
    with tempfile.TemporaryDirectory() as directory:
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        base = f'http://127.0.0.1:{port}'
        db = Path(directory) / 'notes.sqlite'
        env = dict(os.environ, OPENOUTLINER_HOST='127.0.0.1', OPENOUTLINER_PORT=str(port),
                   OPENOUTLINER_DB=str(db), NODE_ENV='test')
        env.pop('OPENOUTLINER_PASSWORD', None)
        server = subprocess.Popen(['node', 'dist/backend/server/index.js'], cwd=ROOT, env=env, stdout=subprocess.DEVNULL)
        try:
            for _ in range(100):
                try:
                    workspace = request(base, '/api/workspaces')[0]
                    break
                except OSError:
                    time.sleep(.1)
            else:
                raise RuntimeError('Test server did not start')
            with sqlite3.connect(db) as conn:
                for i in range(count):
                    parent = workspace['rootNodeId'] if i % 100 == 0 else str(uuid.UUID(int=i - i % 100 + 1))
                    pos = 2 + i // 100 if i % 100 == 0 else i % 100 - 1
                    conn.execute("""INSERT INTO nodes (id,workspace_id,parent_id,position,title,body,created_at,updated_at)
                      VALUES(?,?,?,?,?,?,'2026-10-01T00:00:00.000Z','2026-10-01T00:00:00.000Z')""",
                                 (str(uuid.UUID(int=i + 1)), workspace['id'], parent, pos, f'课程安排 {i}',
                                  '教学内容和课堂笔记 Lesson outline. ' * 4))
            conn.close()
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=os.getenv('OO_CHROMIUM_PATH'))
                for mobile in (False, True):
                    measure(browser, base, mobile, repeats)
                browser.close()
        finally:
            server.terminate()
            server.wait(timeout=10)


if __name__ == '__main__':
    run(int(sys.argv[1]), int(sys.argv[2]))
