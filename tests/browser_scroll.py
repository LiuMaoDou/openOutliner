"""Mobile and desktop scrolling benchmark. Run after npm run build with Python Playwright and Chromium.

    python tests/browser_scroll.py --slowdown 2 --runs 4
    python tests/browser_scroll.py --formatted --jumps --slowdown 4 --runs 4
    python tests/browser_scroll.py --desktop --slowdown 1 --runs 4

Use fresh browser contexts and a disposable loopback database. Compare the
same machine across builds. Frame callbacks approximate UI responsiveness,
not the physical refresh rate of a phone.
"""
import argparse
import json
import os
from pathlib import Path
import socket
import sqlite3
from statistics import median
import subprocess
import tempfile
import time
from playwright.sync_api import sync_playwright
from browser_smoke import ROOT, request


def seed(base, database, formatted=False):
    workspaces = [request(base, '/api/workspaces')[0]]
    for index in range(3):
        workspaces.append(request(base, '/api/workspaces', {'name': f'Profile {index}'}))
    db = sqlite3.connect(database)
    try:
        with db:
            for k, workspace in enumerate(workspaces):
                for i in range(600):
                    title = f'Topic {k} session {i} ' + ('**Calculus**' if i % 4 == 0 else '微积分课程安排')
                    if formatted:
                        title = [
                            f'第 {i} 讲：极限与连续性 (2026-09-01)',
                            f'Unit {i}: **Calculus** and *analysis*',
                            f'Notes {i} / 章节 3.2 - 导数和微分',
                            f'参见 [讲义 {i}](https://example.org/lesson/{i})',
                            f'Week {i} - **Review** (part 2)',
                            f'第 {i} 节：==重点== 与 ~~旧内容~~',
                            f'练习 {i}：函数 f(x) = x + 1',
                            f'代码 {i}：`print(x)` 和 **示例**'
                        ][i % 8]
                    if i % 5 == 1:
                        title += ' 多行标题测试' * 5
                    db.execute('''INSERT INTO nodes
                        (id,workspace_id,parent_id,position,title,body,created_at,updated_at)
                        VALUES (?,?,?,?,?,?,'2026-10-01T00:00:00.000Z','2026-10-01T00:00:00.000Z')''',
                               (f'bench-{k}-{i}', workspace['id'], workspace['rootNodeId'], i,
                                title, '教学内容和课堂笔记 Lesson outline. ' * 4))
    finally:
        db.close()


def measure(browser, base, slowdown, sync_count, desktop=False, jumps=False):
    viewport = {'width': 1440, 'height': 900} if desktop else {'width': 390, 'height': 800}
    selector = '.outlineSurface' if desktop else '.contentGrid'
    with browser.new_context(viewport=viewport, is_mobile=not desktop,
                             has_touch=not desktop, service_workers='block') as context:
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(base)
        page.locator('.nodeTitlePreview').first.wait_for()
        page.evaluate('document.fonts.ready')
        page.evaluate("navigator.locks.request('openoutliner-sync', () => {})")
        page.wait_for_timeout(400)
        session = context.new_cdp_session(page)
        session.send('Emulation.setCPUThrottlingRate', {'rate': slowdown})
        responses = []
        page.on('response', lambda r: responses.append(r.status) if '/api/sync?' in r.url else None)
        frames, gaps, tasks, peak, mounts = page.evaluate("""([syncCount, selector, jumps]) => new Promise(resolve => {
          const surface = document.querySelector(selector)
          const frames = [], tasks = []
          const mounts = {mounted_rows: 0, peak_batch: 0, native_editors: 0}
          const changes = new MutationObserver(records => {
            let batch = 0
            for (const record of records) {
              for (const row of record.addedNodes) {
                batch++
                if (row.querySelector('textarea.nodeTitle')) mounts.native_editors++
              }
            }
            mounts.mounted_rows += batch
            mounts.peak_batch = Math.max(mounts.peak_batch, batch)
          })
          changes.observe(surface.querySelector('.virtualOutlineList'), {childList: true})
          const observer = new PerformanceObserver(list => tasks.push(...list.getEntries()))
          observer.observe({type: 'longtask'})
          let start, previous, gaps = 0, syncs = 0, peak = 0
          function tick(now) {
            start ??= now
            if (previous !== undefined) frames.push(now - previous)
            previous = now
            const elapsed = now - start
            peak = Math.max(peak, surface.scrollTop)
            const top = surface.getBoundingClientRect().top
            const rows = surface.querySelectorAll('.virtualOutlineRow')
            if (!rows.length || rows[rows.length - 1].getBoundingClientRect().bottom < top + surface.clientHeight - 5 ||
                (surface.scrollTop > 190 && rows[0].getBoundingClientRect().top > top + 4)) gaps++
            if (syncs < syncCount && elapsed > 500 + syncs * 1600) {
              window.dispatchEvent(new Event('online'))
              syncs++
            }
            if (elapsed >= 5200) {
              tasks.push(...observer.takeRecords())
              observer.disconnect()
              changes.disconnect()
              resolve([frames, gaps, tasks.map(task => task.duration), peak, mounts])
              return
            }
            // Alternate large jumps and short reversals before the buffer settles.
            surface.scrollTop = jumps
              ? [0, 5800, 5650, 12800, 4200, 4360, 2400, 0][Math.floor(elapsed / 325) % 8]
              : 5800 * (1 - Math.abs(2 * elapsed / 5200 - 1))
            requestAnimationFrame(tick)
          }
          requestAnimationFrame(tick)
        })""", [sync_count, selector, jumps])
        page.evaluate("navigator.locks.request('openoutliner-sync', () => {})")
        assert not errors, errors
        assert peak > 4500, f"Expected real scrolling on {selector}, reached {peak}px"
        assert responses == [200] * sync_count, f'Incomplete sync load: {responses}'
        return dict(fps=round(1000 * len(frames) / sum(frames), 1),
                    p95_ms=round(sorted(frames)[int(len(frames) * .95)], 1),
                    p99_ms=round(sorted(frames)[int(len(frames) * .99)], 1),
                    worst_ms=round(max(frames), 1), over_100_ms=sum(round(ms, 1) > 100 for ms in frames),
                    long_tasks=len(tasks), long_task_ms=round(sum(tasks), 1), uncovered_frames=gaps, **mounts)


def run(runs, slowdown, sync_count=3, desktop=False, formatted=False, jumps=False):
    with tempfile.TemporaryDirectory() as directory:
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        base = f'http://127.0.0.1:{port}'
        database = Path(directory) / 'scroll.sqlite'
        env = dict(os.environ, OPENOUTLINER_HOST='127.0.0.1', OPENOUTLINER_PORT=str(port),
                   OPENOUTLINER_DB=str(database), NODE_ENV='test')
        env.pop('OPENOUTLINER_PASSWORD', None)
        server = subprocess.Popen(['node', 'dist/backend/server/index.js'], cwd=ROOT, env=env)
        try:
            for _ in range(100):
                try:
                    request(base, '/api/health')
                    break
                except OSError:
                    time.sleep(.1)
            seed(base, database, formatted)
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(executable_path=os.getenv('OO_CHROMIUM_PATH'))
                results = []
                for _ in range(runs):
                    results.append(measure(browser, base, slowdown, sync_count, desktop, jumps))
                    print(json.dumps(results[-1]), flush=True)
                browser.close()
                print('Median', json.dumps({k: median(r[k] for r in results) for k in results[0]}))
        finally:
            server.terminate()
            server.wait(timeout=5)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--desktop', action='store_true', help='Use the desktop outline scroller at 1440 x 900')
    parser.add_argument('--runs', type=int, default=4)
    parser.add_argument('--slowdown', type=float, default=2)
    parser.add_argument('--formatted', action='store_true', help='Include punctuation, links and mixed Markdown')
    parser.add_argument('--jumps', action='store_true', help='Alternate distant jumps and short reversals')
    parser.add_argument('--no-sync', action='store_true', help='Skip the three online events for a scroll-only control')
    args = parser.parse_args()
    if args.runs < 1 or args.slowdown < 1:
        parser.error('runs and slowdown must be at least 1')
    run(args.runs, args.slowdown, 0 if args.no_sync else 3, args.desktop, args.formatted, args.jumps)
