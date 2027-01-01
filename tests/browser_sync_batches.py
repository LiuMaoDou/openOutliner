"""Run after npm run build with Python Playwright, Chromium and WebKit installed."""
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import urllib.error
import urllib.request

from playwright.sync_api import expect, sync_playwright
from browser_remaining import row, switch
from browser_smoke import READ_STATE, ROOT, request


def sync(page):
    page.evaluate("""async () => {
        await navigator.locks.request('openoutliner-sync', () => {})
        window.dispatchEvent(new Event('online'))
        await navigator.locks.request('openoutliner-sync', () => {})
    }""")
    return page.evaluate(READ_STATE)


def edit(page, node, value):
    target = row(page, node)
    target.locator('.nodeTitlePreview').click()
    page.evaluate("""value => { window.saved = new Promise(resolve =>
        window.addEventListener('outliner-draft-saved', e => {if(e.detail.value===value)resolve(true)})) }""", value)
    target.locator('textarea.nodeTitle').fill(value)
    target.locator('textarea.nodeTitle').blur()
    page.wait_for_function("() => window.saved")


def check(browser, base, case):
    assert base.startswith("http://127.0.0.1:")
    workspace = request(base, '/api/workspaces', {'name': 'Batch ' + case})
    node = request(base, '/api/nodes', {'parentId': workspace['rootNodeId'], 'title': 'A'})

    def cloud(node_id):
        return next((n for n in request(base, '/api/sync')['data']['nodes'] if n['id'] == node_id), None)

    with browser.new_context(service_workers="block") as context:
        page = context.new_page()
        page.set_default_timeout(10000)
        page.goto(base)
        switch(page, workspace, node)
        sync(page)
        lost = []

        def drop(route):
            if route.request.method == 'POST' and not lost:
                lost.append(route.request.post_data_json)
                if case != 'cancel':
                    assert route.fetch().ok
            route.abort()

        page.route('**/api/sync**', drop)
        if case == 'purge':
            target = row(page, node)
            target.locator('.nodeTitlePreview').click()
            target.locator('textarea.nodeTitle').evaluate('el=>el.setSelectionRange(el.value.length,el.value.length)')
            page.keyboard.press('Enter')
            current = page.locator('.nodeRow:not([data-node-id^="temp-"]):has(textarea.nodeTitle:focus)')
            expect(current).not_to_have_attribute('data-node-id', node['id'])
            item_id = current.get_attribute('data-node-id')
            current.locator('textarea.nodeTitle').fill('offline item')
            current.locator('textarea.nodeTitle').blur()
            sync(page)
            assert cloud(item_id)['title'] == 'offline item'
            for path in ['/api/nodes/' + item_id, '/api/recycle-bin']:
                with urllib.request.urlopen(urllib.request.Request(base + path, method='DELETE')) as response:
                    assert response.status == 200
            assert not cloud(item_id)
        else:
            edit(page, node, 'B')
            sync(page)
            assert cloud(node['id'])['title'] == ('A' if case == 'cancel' else 'B')
            if case in ('A', 'C', 'cancel', 'conflict'):
                edit(page, node, 'A' if case in ('cancel', 'conflict') else case)
                sync(page)
        if case == 'conflict':
            with urllib.request.urlopen(urllib.request.Request(
                    base + '/api/nodes/' + node['id'], method='PATCH', data=b'{"title":"desktop"}',
                    headers={'Content-Type': 'application/json'})) as response:
                assert response.status == 200
        assert len(lost) == 1 and lost[0]['batchId']
        # Close the page while the journal is unresolved. On startup the next
        # instance must use IndexedDB, not any in-memory request variables.
        page.close()
        page = context.new_page()
        page.goto(base)
        switch(page, workspace, node)
        state = sync(page)
        if case == 'conflict':
            assert state['conflict']['canMerge']
            assert cloud(node['id'])['title'] == 'desktop'
            expect(row(page, node).locator('textarea.nodeTitle')).to_have_value('A')
            return
        assert not state.get('conflict')
        assert state['revision'] == request(base, '/api/sync')['revision']
        expected = {'retry': 'B', 'C': 'C'}.get(case, 'A')
        assert cloud(node['id'])['title'] == expected
        expect(row(page, node).locator('textarea.nodeTitle')).to_have_value(expected)
        if case == 'purge':
            assert not cloud(item_id)
            assert any(r['object_id'] == item_id for r in request(base, '/api/sync/deletions')['removals'])
        if case == 'cancel':
            try:
                request(base, '/api/sync', lost[0])
                raise AssertionError("late upload accepted after cancellation")
            except urllib.error.HTTPError as error:
                assert error.code == 409
            assert cloud(node['id'])['title'] == 'A'

        def corrupt(route):
            wrong = request(base, '/api/sync')
            next(n for n in wrong['data']['nodes'] if n['id'] == node['id'])['title'] = 'wrong'
            route.fulfill(json=wrong)

        page.route('**/api/sync**', corrupt)
        after = sync(page)
        assert after['base'] == state['base'] and not after.get('conflict')
        expect(row(page, node).locator('textarea.nodeTitle')).to_have_value(expected)


def purge(base, item):
    for path in ['/api/nodes/' + item['id'], '/api/recycle-bin']:
        with urllib.request.urlopen(urllib.request.Request(base + path, method='DELETE')) as response:
            assert response.status == 200


def late_receipts(browser, base, mode):
    """A lagging client must recheck receipts even when the cloud revision is unchanged."""
    assert base.startswith("http://127.0.0.1:")
    ws = request(base, '/api/workspaces', {'name': 'Long offline ' + mode})
    anchor = request(base, '/api/nodes', {'parentId': ws['rootNodeId'], 'title': 'Anchor'})
    removed = request(base, '/api/nodes', {'parentId': ws['rootNodeId'], 'title': 'Stale'})
    with browser.new_context(service_workers='block') as context:
        page = context.new_page()
        page.set_default_timeout(12000)
        page.goto(base)
        switch(page, ws, anchor)
        initial = sync(page)
        assert initial['revision'] == request(base, '/api/sync')['revision']
        if mode == 'shift':
            page.route('**/api/sync**', lambda route: route.abort())
            target = row(page, anchor)
            target.locator('.nodeTitlePreview').click()
            target.locator('textarea.nodeTitle').evaluate('el=>el.setSelectionRange(el.value.length,el.value.length)')
            page.keyboard.press('Enter')
            current = page.locator('.nodeRow:not([data-node-id^="temp-"]):has(textarea.nodeTitle:focus)')
            expect(current).not_to_have_attribute('data-node-id', anchor['id'])
            item_id = current.get_attribute('data-node-id')
            current.locator('textarea.nodeTitle').fill('New sibling')
            current.locator('textarea.nodeTitle').blur()
            sync(page)
            purge(base, removed)
            page.unroute('**/api/sync**')
            responses = []
            page.on('response', lambda r: responses.append(r.status) if '/api/sync?' in r.url else None)
            sync(page)
            state = sync(page)
            assert 409 in responses and not state.get('conflict'), responses
            cloud = request(base, '/api/sync')
            assert [n['title'] for n in cloud['data']['nodes'] if n['id'] == item_id] == ['New sibling']
            assert not any(n['id'] == removed['id'] for n in cloud['data']['nodes'])
        else:
            purge(base, removed)
            log = request(base, '/api/sync/deletions')
            partial = {**log, 'removals': [r for r in log['removals'] if r['object_id'] != removed['id']]}
            page.route('**/api/sync/deletions', lambda route: route.fulfill(json=partial))
            state = sync(page)
            assert state.get('conflict') and state['revision'] == initial['revision']
            page.get_by_role('button', name='冲突记录', exact=True).click()
            page.get_by_text('已暂停同步', exact=True).wait_for()
            page.unroute('**/api/sync/deletions')
            if mode == 'manual':
                page.get_by_role('button', name='刷新冲突记录').click()
            else:
                page.evaluate("""() => {
                    const now = Date.now()
                    Date.now = () => now + 62000
                    window.dispatchEvent(new Event('focus'))
                }""")
            page.get_by_text('没有待处理的冲突', exact=True).wait_for()
            page.get_by_role('button', name='历史记录 · 1').click()
            expect(page.get_by_role('button', name='下载本机版本')).to_be_visible()
            expect(page.get_by_role('button', name='下载云端版本')).to_be_visible()
            cloud = request(base, '/api/sync')
            assert cloud['revision'] == log['revision']
        page.reload()
        page.locator('#sidebar-system-workspaces').wait_for(state='attached')
        final = sync(page)
        assert not final.get('conflict') and final['revision'] == cloud['revision']


def interrupted_commit(browser, base, fault):
    """No network write without the durable journal, no acknowledgement on a partial local commit."""
    assert base.startswith("http://127.0.0.1:")
    workspace = request(base, '/api/workspaces', {'name': 'Storage ' + fault})
    node = request(base, '/api/nodes', {'parentId': workspace['rootNodeId'], 'title': 'Original'})
    with browser.new_context(service_workers="block") as context:
        page = context.new_page()
        page.set_default_timeout(10000)
        page.goto(base)
        switch(page, workspace, node)
        before = sync(page)
        uploads = []
        page.on('request', lambda req: uploads.append(req.url) if req.method == 'POST' and '/api/sync?' in req.url else None)
        page.evaluate("""fault => {
            const store = IDBObjectStore.prototype
            const method = fault === 'before' ? 'put' : 'delete'
            const original = store[method]
            window.faults = 0
            store[method] = function(...args) {
                if (args[method === 'put' ? 1 : 0] === 'sync-pending-v1') {
                    window.faults++
                    throw new DOMException('Injected quota error', 'QuotaExceededError')
                }
                return original.apply(this, args)
            }
            window.restoreWrites = () => { store[method] = original }
        }""", fault)
        edit(page, node, 'Durable')
        state = sync(page)
        assert page.evaluate('window.faults') > 0
        assert state['revision'] == before['revision']
        assert len(uploads) == (0 if fault == 'before' else 1)
        assert request(base, '/api/nodes/' + node['id'])['title'] == ('Original' if fault == 'before' else 'Durable')
        if fault != 'before':
            def bad_receipt(route):
                if fault == 'auth':
                    route.fulfill(status=401)
                else:
                    receipt = route.fetch().json()
                    route.fulfill(json={**receipt, 'hash': '0' * 64})
            page.route('**/api/sync/batches/**', bad_receipt)
            page.evaluate('window.restoreWrites()')
            edit(page, node, 'Latest')
            assert sync(page)['revision'] == before['revision']
            assert request(base, '/api/nodes/' + node['id'])['title'] == 'Durable'
        page.close()
        page = context.new_page()
        page.goto(base)
        switch(page, workspace, node)
        final = sync(page)
        expected = 'Durable' if fault == 'before' else 'Latest'
        expect(row(page, node).locator('textarea.nodeTitle')).to_have_value(expected)
        assert request(base, '/api/nodes/' + node['id'])['title'] == expected
        assert final['revision'] == request(base, '/api/sync')['revision'] and not final.get('conflict')


def run():
    with tempfile.TemporaryDirectory() as directory, socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
        probe.close()
        base = f'http://127.0.0.1:{port}'
        env = dict(os.environ, OPENOUTLINER_HOST='127.0.0.1', OPENOUTLINER_PORT=str(port),
                   OPENOUTLINER_DB=str(Path(directory) / 'test.sqlite'), NODE_ENV='test')
        env.pop('OPENOUTLINER_PASSWORD', None)
        server = subprocess.Popen(['node', 'dist/backend/server/index.js'], cwd=ROOT, env=env)
        try:
            with sync_playwright() as playwright:
                for engine in (playwright.chromium, playwright.webkit):
                    with engine.launch() as browser:
                        for case in ('retry', 'A', 'C', 'cancel', 'purge', 'conflict'):
                            check(browser, base, case)
                            print('PASS', engine.name, case, flush=True)
                        if engine == playwright.chromium:
                            # Exceed WebKit's small-Blob path before exercising the worker round trip.
                            ws = request(base, '/api/workspaces', {'name': 'Large snapshot'})
                            request(base, '/api/nodes', {'parentId': ws['rootNodeId'], 'title': 'Large',
                                                        'body': '大纲 🌏 ' * 18000})
                        for case in ('manual', 'retry-timer', 'shift'):
                            late_receipts(browser, base, case)
                            print('PASS', engine.name, 'late receipts', case, flush=True)
                        for fault in ('before', 'auth', 'bad-hash'):
                            interrupted_commit(browser, base, fault)
                            print('PASS', engine.name, 'interrupted commit', fault, flush=True)
        finally:
            server.terminate()
            server.wait(timeout=5)


if __name__ == "__main__":
    run()
