"""Run after npm run build. Exercise actual taps in a wrapped mobile editor.

Compare caret offsets with exhaustive code-point measurements made outside
the timed section. Use only a disposable database and generated text.
"""
import json
import os
import socket
import statistics
import subprocess
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright
from browser_smoke import ROOT, request


def measure(browser, base, note):
    with browser.new_context(viewport={'width': 390, 'height': 800}, is_mobile=True,
                             has_touch=True, service_workers='block') as context:
        page = context.new_page()
        page.goto(base)
        row = page.locator(f'.nodeRow[data-node-id="{note["id"]}"]')
        editor = row.locator('.nodeTitle')
        editor.wait_for(state='attached')
        page.evaluate('document.fonts.ready')
        editor.focus()
        page.wait_for_timeout(300)
        page.evaluate("""() => {
          window.sample = {}
          for (const key of ['getBoundingClientRect', 'getClientRects']) {
            const original = Range.prototype[key]
            Range.prototype[key] = function() {
              sample.reads++
              return original.call(this)
            }
          }
          addEventListener('click', e => {
            window.sample = {start: performance.now(), reads: 0, x: e.clientX, y: e.clientY}
          }, true)
          addEventListener('click', e => {
            sample.ms = performance.now() - sample.start
            sample.offset = e.target.selectionStart
          })
        }""")
        session = context.new_cdp_session(page)
        session.send('Emulation.setCPUThrottlingRate', {'rate': 2})
        results = []
        for pos in [.12, .5, .88]:
            editor.evaluate("""(el, pos) => {
              const box = el.getBoundingClientRect()
              el.closest('.contentGrid').scrollTop += box.top + pos * box.height - innerHeight / 2
            }""", pos)
            page.wait_for_timeout(200)
            rects = row.locator('.nodeTitleMeasure').evaluate("""el => {
              const node = el.firstChild
              const range = document.createRange()
              const rects = []
              let i = 0
              for (const ch of node.data) {
                range.setStart(node, i)
                range.setEnd(node, i + ch.length)
                const r = range.getBoundingClientRect()
                if (r.width || r.height) rects.push([i, ch.length, r.left, r.right, r.top, r.bottom])
                i += ch.length
              }
              return rects
            }""")
            for x, y in [(55, 270), (108, 335), (143, 407), (191, 501), (232, 566)]:
                page.evaluate("window.sample = {}")
                page.touchscreen.tap(x, y)
                sample = page.evaluate('sample')
                assert 'offset' in sample, sample
                cx, cy = sample['x'], sample['y']
                def distance(r):
                    return 1000 * max(0, r[4] - cy, cy - r[5]) + max(0, r[2] - cx, cx - r[3])
                i, length, left, right, *_ = min(rects, key=distance)
                expected = i if cx <= (left + right) / 2 else i + length
                assert sample['offset'] == expected, (sample, expected)
                results.append(sample)
                page.wait_for_timeout(100)
        assert editor.input_value() == note['title']
        print(json.dumps(dict(taps=len(results), chars=len(note['title']),
                              medianMs=round(statistics.median(s['ms'] for s in results), 2),
                              medianReads=statistics.median(s['reads'] for s in results),
                              worstMs=round(max(s['ms'] for s in results), 2))))


def run():
    with tempfile.TemporaryDirectory() as directory:
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        base = f'http://127.0.0.1:{port}'
        env = dict(os.environ, OPENOUTLINER_HOST='127.0.0.1', OPENOUTLINER_PORT=str(port),
                   OPENOUTLINER_DB=str(Path(directory) / 'tap.sqlite'), NODE_ENV='test')
        env.pop('OPENOUTLINER_PASSWORD', None)
        server = subprocess.Popen(['node', 'dist/backend/server/index.js'], cwd=ROOT, env=env, stdout=subprocess.DEVNULL)
        try:
            for _ in range(100):
                try:
                    ws = request(base, '/api/workspaces')[0]
                    break
                except OSError:
                    time.sleep(.1)
            else:
                raise RuntimeError('Test server did not start')
            text = ('极限与连续性 📚 Calculus 数学分析课程讲义 العربية ' * 72).strip()
            note = request(base, '/api/nodes', {'parentId': ws['rootNodeId'], 'title': text})
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=os.getenv('OO_CHROMIUM_PATH'))
                measure(browser, base, note)
                multiline = request(base, '/api/nodes', {
                    'parentId': ws['rootNodeId'], 'title': ('中文 🇩🇪 abc\n\n\n每周总结\n' * 36).strip()
                })
                measure(browser, base, multiline)
                browser.close()
        finally:
            server.terminate()
            server.wait(timeout=10)


if __name__ == '__main__':
    run()
