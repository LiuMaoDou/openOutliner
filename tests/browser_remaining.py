"""Production React regression coverage for the remaining audit findings.
Only disposable loopback servers and generated notes are used.
"""
from __future__ import annotations
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright
from browser_smoke import ROOT, ARTIFACTS, request


def row(page, node):
    return page.locator(f'.nodeRow[data-node-id="{node["id"]}"]')


def switch(page, workspace, first):
    page.locator(f'.workspaceItem[data-workspace-drop-id="{workspace["id"]}"] input').click()
    row(page, first).locator('.nodeTitlePreview').wait_for(state='visible')


def offline_editor_check(browser, base, workspace, node):
    with browser.new_context(viewport={'width': 1440, 'height': 950}) as context:
        page = context.new_page()
        page.add_init_script("""
          window.completedTasks = []
          const post = Worker.prototype.postMessage
          Worker.prototype.postMessage = function(message, ...rest) {
            if (message?.task) {
              const track = event => {
                if (event.data?.id !== message.id) return
                this.removeEventListener('message', track)
                if (!event.data.error) completedTasks.push(message.task)
              }
              this.addEventListener('message', track)
            }
            return post.call(this, message, ...rest)
          }
        """)
        page.goto(base)
        page.locator('.nodeRow').first.wait_for()
        page.evaluate('navigator.serviceWorker.ready')
        page.wait_for_function('navigator.serviceWorker.controller !== null')
        page.evaluate("navigator.locks.request('openoutliner-sync', () => {})")
        assert 'apply' in page.evaluate('completedTasks')
        # An unchanged sync must verify both revisions and refresh status
        # without deserializing the entire database on the UI thread.
        count = page.evaluate("""async () => {
          const get = IDBObjectStore.prototype.get
          let reads = 0
          IDBObjectStore.prototype.get = function(key) {
            if (key === 'current') reads++
            return get.call(this, key)
          }
          window.completedTasks = []
          try {
            window.dispatchEvent(new Event('online'))
            await navigator.locks.request('openoutliner-sync', () => {})
            return reads
          } finally {
            IDBObjectStore.prototype.get = get
          }
        }""")
        assert count == 0
        assert {'storedSync', 'decode', 'storedStatus'}.issubset(page.evaluate('completedTasks'))
        context.set_offline(True)
        page.reload()
        page.locator('.nodeRow').first.wait_for()
        page.evaluate("navigator.locks.request('openoutliner-sync', () => {})")
        assert {'status', 'storedRead'}.issubset(page.evaluate('completedTasks'))
        # The worker has cached the editor, but the page hasn't executed it.
        assert not page.evaluate("performance.getEntriesByType('resource').some(e => e.name.includes('/KnowledgeEditor-'))")
        page.evaluate("""() => {
          const get = IDBObjectStore.prototype.get
          window.stateReads = 0
          IDBObjectStore.prototype.get = function(key) {
            if (key === 'current') window.stateReads++
            return get.call(this, key)
          }
        }""")
        switch(page, workspace, node)
        assert page.evaluate('window.stateReads') == 0
        row(page, node).locator('.nodeTitlePreview').click(button='right')
        page.get_by_role('menuitem', name='Add Knowledge').click()
        editor = page.get_by_role('dialog', name='知识编辑器')
        expect(editor.get_by_role('textbox', name='内容')).to_be_editable()


def unavailable_worker_check(browser, base, node):
    with browser.new_context(service_workers='block') as context:
        page = context.new_page()
        page.add_init_script("""
          window.workerAttempts = 0
          window.Worker = class {
            constructor() { workerAttempts++; throw new DOMException('blocked', 'SecurityError') }
          }
        """)
        page.goto(base)
        target = row(page, node)
        target.locator('.nodeTitlePreview').wait_for()
        page.evaluate("navigator.locks.request('openoutliner-sync', () => {})")
        context.set_offline(True)
        target.locator('.nodeTitlePreview').click()
        page.evaluate("""window.saved = false;
            window.addEventListener('outliner-draft-saved', () => { window.saved = true }, { once: true })""")
        target.locator('textarea.nodeTitle').fill('Offline fallback edit')
        page.wait_for_function('window.saved', timeout=8000)
        assert page.evaluate('workerAttempts') == 1
        page.route('**/api/sync**', lambda route: route.abort())
        context.set_offline(False)
        page.reload()
        expect(target.locator('textarea.nodeTitle')).to_have_value('Offline fallback edit')


def mobile_touch_check(browser, base):
    workspace = request(base, '/api/workspaces')[0]
    for index in range(24):
        request(base, '/api/workspaces', {'name': f'Mobile workspace {index}'})
    for index in range(80):
        title = f'Mobile row {index}' if index % 3 else f'**Row {index}** ' + '多行标题 ' * 6
        last = request(base, '/api/nodes', {'parentId': workspace['rootNodeId'], 'title': title})
    for depth in range(1, 11):
        last = request(base, '/api/nodes', {'parentId': last['id'], 'title': f'Nested {depth}'})
    with browser.new_context(viewport={'width': 390, 'height': 800}, is_mobile=True,
                             has_touch=True, service_workers='block') as context:
        page = context.new_page()
        page.goto(base)
        page.locator('.nodeTitlePreview').nth(7).wait_for()
        # Expired credentials with a local copy must leave the outline usable.
        page.route('**/api/sync**', lambda route: route.fulfill(status=401))
        page.reload()
        page.locator('.syncIndicatorAttention').wait_for(state='attached')
        expect(page.locator('.syncDetails')).to_have_count(0)
        cdp = context.new_cdp_session(page)

        def swipe(handle, hold=False):
            box = handle.bounding_box()
            x, y = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
            assert 0 < x < 390 and 100 < y < 800

            def touch(kind, offset=0):
                points = [] if kind in ('End', 'Cancel') else [{'x': x, 'y': y - offset}]
                cdp.send('Input.dispatchTouchEvent', {'type': 'touch' + kind, 'touchPoints': points})

            touch('Start')
            expect(page.locator('.nodeTitle:focus')).to_have_count(0)
            if hold:
                page.wait_for_timeout(550)
            for distance in (20, 40, 60, 80, 100):
                touch('Move', distance)
            if hold:
                expect(page.locator('body.isDraggingWorkspace')).to_have_count(1)
                touch('Cancel')
            else:
                expect(page.locator('body.isDraggingWorkspace, body.isDraggingNode')).to_have_count(0)
                touch('End')

        for selector in ('.nodeTitlePreview', '.dragHandle'):
            swipe(page.locator(selector).nth(7))
            page.wait_for_function("document.querySelector('.contentGrid').scrollTop > 0")
            expect(page.locator('.nodeTitle:focus')).to_have_count(0)
            page.locator('.contentGrid').evaluate('el => el.scrollTop = 0')
        # Scroll through mixed-height titles and back. Newly mounted editors
        # should only be sized on focus, never as a side effect of scrolling.
        surface = page.locator('.contentGrid')
        first = page.locator('.virtualOutlineRow[data-index="0"]')
        surface.evaluate('el => el.scrollTop = el.scrollHeight')
        expect(first).to_have_count(0)
        last_title = page.locator('.nodeTitlePreview strong').filter(has_text='Row 78')
        expect(last_title).to_have_count(1)
        guides = row(page, last).locator('.nodeTreeGuides i')
        expect(guides).to_have_count(6)
        # Re-wrap previously measured rows and verify the positioning and
        # height caches agree after changing orientation in both directions.
        for width, height in [(760, 390), (390, 800)]:
            page.set_viewport_size({'width': width, 'height': height})
            expect(guides).to_have_count(10 if width == 760 else 6)
            page.wait_for_function('''() => {
              const rows = [...document.querySelectorAll('.virtualOutlineRow')]
              const surface = document.querySelector('.contentGrid').getBoundingClientRect()
              const boxes = rows.map(el => el.getBoundingClientRect())
              return boxes.length > 2 && boxes.length < 65 &&
                boxes.some(r => r.bottom > surface.top && r.top < surface.bottom) &&
                boxes.every((box, i) => !i || Math.abs(box.top - boxes[i-1].bottom) < 1.1)
            }''')
        expect(page.locator('.nodeTitle[style*="height"]')).to_have_count(0)
        surface.evaluate('el => el.scrollTop = 0')
        expect(first).to_be_in_viewport()
        expect(last_title).to_have_count(0)
        expect(page.locator('.nodeTitleMeasure')).to_have_count(0)
        # The offline shell contains the actual icons. A repeated row has no
        # additional SVG path trees for the calendar, menu or delete action.
        icons = first.locator('.nodeDateAddButton, .nodeMenuButton, .iconButton.danger')
        expect(icons).to_have_count(3)
        assert icons.evaluate_all('''els => els.every(el =>
          el.childElementCount === 0 && getComputedStyle(el, '::after').maskImage.includes('data:image/svg+xml'))''')
        expect(page.locator('.nodeDatePicker')).to_have_count(0)
        page.evaluate("HTMLInputElement.prototype.showPicker = function() { window.picked = this.type }")
        page.locator('.nodeDateAddButton').nth(3).evaluate('button => button.click()')
        assert page.evaluate('window.picked') == 'date'
        expect(page.locator('.nodeDatePicker')).to_have_count(1)
        page.locator('.nodeTitlePreview').nth(4).tap()
        expect(page.locator('.nodeTitle').nth(4)).to_be_focused()
        expect(page.locator('.nodeTitleMeasure')).to_have_count(1)
        # A new row must resolve a real editor on the first tap. Cross the
        # window boundary during composition, then move into a deferred row.
        editor = page.locator('textarea.nodeTitle:focus')
        previous = editor.input_value()
        editor.evaluate('el => el.setSelectionRange(el.value.length, el.value.length)')
        page.evaluate('''() => {
          window.savedMobile = false
          window.addEventListener('outliner-draft-saved', event => {
            if (event.detail.value.endsWith('数学')) window.savedMobile = true
          })
        }''')
        cdp.send('Input.imeSetComposition', {'text': 'shuxue', 'selectionStart': 6, 'selectionEnd': 6})
        indent = page.get_by_role('toolbar', name='大纲编辑').get_by_role('button', name='缩进')
        expect(indent).to_be_disabled()
        surface.evaluate('el => el.scrollTop += 100')
        cdp.send('Input.insertText', {'text': '数学'})
        expect(page.locator('.mobileEditToolbar fieldset')).to_be_enabled()
        expect(editor).to_have_value(previous + '数学')
        editor.press('ArrowDown')
        expect(page.locator('.nodeTitle').nth(5)).to_be_focused()
        page.wait_for_function('window.savedMobile', timeout=8000)
        surface.evaluate('el => el.scrollTop = el.scrollHeight')
        expect(first).to_have_count(0)
        surface.evaluate('el => el.scrollTop = 0')
        expect(first).to_be_in_viewport()
        page.locator('.nodeTitle').nth(4).focus()
        expect(editor).to_have_value(previous + '数学')
        page.locator('.mobileSidebarToggle').tap()
        page.locator('.syncIndicator').tap()
        expect(page.get_by_label('访问密码')).to_be_visible()
        page.locator('.syncClose').tap()
        expect(page.locator('.syncDetails')).to_have_count(0)
        handle = page.locator('.workspaceDragHandle').nth(2)
        swipe(handle, hold=True)
        expect(page.locator('body.isDraggingWorkspace')).to_have_count(0)
        swipe(handle)
        page.wait_for_function("document.querySelector('.workspaceGroup').scrollTop > 0")
        expect(page.locator('.sidebar')).to_be_visible()
        title = page.locator('button.workspaceItemTitle').nth(6)
        name = title.inner_text()
        title.tap()
        expect(page.locator('.workspaceTitleInput')).to_have_value(name)
        expect(page.locator('.sidebar')).not_to_be_visible()
        # Scrolling extends the existing lock deadline. If the timer is
        # suspended, the first input after expiry must still be intercepted.
        assert page.evaluate("""() => {
          const now = Date.now
          const start = now()
          const dialog = document.querySelector('dialog.privacyScreen')
          try {
            Date.now = () => start + 240000
            window.dispatchEvent(new Event('scroll'))
            Date.now = () => start + 310000
            window.dispatchEvent(new Event('scroll'))
            if (dialog.open) return false
            Date.now = () => start + 611000
            const event = new PointerEvent('pointerdown', { cancelable: true })
            window.dispatchEvent(event)
            return dialog.open && event.defaultPrevented
          } finally { Date.now = now }
        }""")
        page.keyboard.press('Enter')
        expect(page.locator('dialog.privacyScreen')).not_to_be_visible()


def system_drop_check(browser, base):
    source = request(base, '/api/workspaces', {'name': 'System drop source'})
    targets = ['Inbox', 'Today', 'Week', 'Month', 'Year', 'Life', 'Inbox']
    nodes = [request(base, '/api/nodes', {'parentId': source['rootNodeId'], 'title': f'Outline {i}'})
             for i, _ in enumerate(targets)]
    child = request(base, '/api/nodes', {'parentId': nodes[0]['id'], 'title': 'Child outline'})
    nested = request(base, '/api/nodes', {'parentId': nodes[1]['id'], 'title': 'Undated planning child'})
    request(base, '/api/nodes', {'parentId': source['rootNodeId'], 'title': 'Ordinary workspace only'})
    assert not any(workspace['id'].startswith('system:') for workspace in request(base, '/api/workspaces'))
    with browser.new_context(viewport={'width': 1440, 'height': 1000}) as context:
        page = context.new_page()
        page.goto(base)
        page.locator('#sidebar-system-workspaces').wait_for(state='visible')
        switch(page, source, nodes[0])
        context.set_offline(True)
        for index, (node, name) in enumerate(zip(nodes, targets)):
            handle = row(page, node).locator('.dragHandle')
            target = page.locator('#sidebar-system-workspaces').get_by_role('button', name=name, exact=True)
            start, end = handle.bounding_box(), target.bounding_box()
            assert start and end
            page.mouse.move(start['x'] + start['width'] / 2, start['y'] + start['height'] / 2)
            page.mouse.down()
            page.mouse.move(end['x'] + end['width'] / 2, end['y'] + end['height'] / 2, steps=12)
            expect(target).to_have_class('systemWorkspaceItem outlineDropTarget')
            expect(page.locator('.dragPreview')).to_have_text(f'Outline {index} → {name}')
            page.mouse.up()
            expect(page.get_by_role('heading', name=name, exact=True)).to_be_visible()
            expect(row(page, node)).to_be_visible()
            if name == 'Inbox':
                expect(row(page, child)).to_be_visible()
            if index < len(nodes) - 1:
                switch(page, source, nodes[index + 1])
                expect(row(page, node)).to_have_count(0)

        overview = page.get_by_role('region', name='Planning lists')
        for index, name in enumerate(targets[1:-1], start=1):
            group = overview.locator('details').filter(has=page.locator('summary').get_by_text(name, exact=False))
            expect(group.get_by_text(f'Outline {index}', exact=True)).to_be_visible()
        expect(overview.get_by_text('Ordinary workspace only')).to_have_count(0)
        expect(overview.get_by_text('Child outline', exact=True)).to_have_count(0)
        page.get_by_role('textbox', name='Search').fill('Undated planning')
        expect(overview.locator('li')).to_have_count(1)
        overview.get_by_text('Undated planning child').click()
        expect(page.get_by_role('heading', name='Today', exact=True)).to_be_visible()
        expect(row(page, nested)).to_have_attribute('data-selected', 'true')


def point(page, node, text):
    return row(page, node).locator('.nodeTitlePreview').evaluate("""(root, text) => {
      const walk=document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let node;
      while(node=walk.nextNode()) {
        const at=node.textContent.indexOf(text); if(at<0) continue;
        const range=document.createRange(); range.setStart(node,at);range.setEnd(node,at+1);
        const r=range.getBoundingClientRect();return {x:r.left+r.width*.15,y:r.top+r.height/2};
      }
      throw Error('Visible test word missing: '+text);
    }""", text)


def arm_failure(page):
    # Finish blur-triggered workspace/draft saves before arming the next write.
    page.evaluate("""async () => {
      document.activeElement?.blur();
      await new Promise(resolve=>setTimeout(resolve,0));
      await navigator.locks.request('openoutliner-data',()=>{});
      await new Promise(resolve=>setTimeout(resolve,0));
    }""")
    # Abort a real IndexedDB write before commit, release the data lock, then
    # delay only that mutation's rejection while another workspace loads.
    page.evaluate("""() => {
      if (!window.__originalLocks) {
        window.__originalLocks=navigator.locks.request.bind(navigator.locks);
        const put=IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put=function(value,key) {
          if(window.__holdMutation && this.name==='state' && key==='current' &&
             this.transaction.db.name==='openoutliner-offline-v1' && this.transaction.mode==='readwrite') {
            window.__holdMutation=false;
            const failure=window.__injectedFailure=new Error('Injected delayed mutation failure');
            this.transaction.abort();
            throw failure;
          }
          return put.apply(this,arguments);
        };
        navigator.locks.request=(...args)=>window.__originalLocks(...args).catch(error=>{
          if(error===window.__injectedFailure) {
            window.__held=true;
            return new Promise((resolve,reject)=>{window.__rejectMutation=()=>reject(error);});
          }
          throw error;
        });
      }
      window.__held=false;window.__injectedFailure=null;window.__holdMutation=true;
    }""")


def editor_checks(page, a, b, nodes, other, mapped):
    page.route('**/api/sync*', lambda route: route.abort())
    for node, word, expected in mapped:
        pt=point(page,node,word)
        page.mouse.click(pt['x'],pt['y'])
        editor=row(page,node).locator('textarea.nodeTitle')
        assert editor.evaluate('e=>e.selectionStart') == expected, (node['title'],word,editor.evaluate('e=>e.selectionStart'),expected)
        page.locator('.workspaceTitleInput').click()
    print('PASS real Markdown source caret cases',flush=True)
    # Focused native selection -> node mode -> real keyboard Copy.
    first=row(page,nodes[0]).locator('.nodeTitlePreview').bounding_box()
    last=row(page,nodes[2]).locator('.nodeTitlePreview').bounding_box()
    assert first and last
    page.mouse.click(first['x']+15,first['y']+first['height']/2)
    editor=row(page,nodes[0]).locator('textarea.nodeTitle')
    editor.press('Home');editor.press('Shift+ArrowRight');editor.press('Shift+ArrowRight')
    native=editor.evaluate('e=>e.value.slice(e.selectionStart,e.selectionEnd)')
    page.keyboard.press('ControlOrMeta+c')
    assert page.evaluate('navigator.clipboard.readText()') == native
    page.evaluate("""() => {
      window.__pointerLog=[];
      for(const type of ['pointerdown','pointermove','pointercancel','pointerup','dragstart','focusout']) {
        window.addEventListener(type,e=>window.__pointerLog.push({type,target:e.target?.className,buttons:e.buttons,
          active:document.activeElement?.className, x:e.clientX,y:e.clientY,
          selected:[...document.querySelectorAll('.nodeRow[data-selected="true"]')].map(n=>n.dataset.nodeId)}),true);
      }
    }""")
    page.mouse.move(first['x']+15,first['y']+first['height']/2);page.mouse.down()
    page.mouse.move(last['x']+70,last['y']+last['height']/2,steps=15);page.mouse.up()
    page.mouse.move(1300,950)
    page.wait_for_function('ids=>ids.every(id=>document.querySelector(`[data-node-id="${id}"]`)?.dataset.selected==="true")',arg=[n['id'] for n in nodes])
    page.keyboard.press('ControlOrMeta+c')
    assert page.evaluate('navigator.clipboard.readText()') == '\n'.join(row(page,n).locator('textarea.nodeTitle').input_value() for n in nodes)
    print('PASS real native and multi-row keyboard copy',flush=True)
    # Keep a failed operation in flight while switching to another real workspace.
    page.locator('.workspaceTitleInput').click();page.locator('.workspaceTitleInput').evaluate('e=>e.blur()')
    arm_failure(page)
    row(page,nodes[0]).locator('button.danger').click()
    page.wait_for_function('window.__held === true')
    switch(page,b,other)
    page.evaluate('window.__rejectMutation()')
    page.locator('.errorBar').filter(has_text='Injected delayed mutation failure').wait_for()
    assert row(page,other).count()==1
    assert row(page,nodes[0]).count()==0
    switch(page,a,nodes[0])
    print('PASS failed delete cannot overwrite another workspace',flush=True)
    # Reverting a deletion must preserve a later title edit in this workspace.
    page.locator('.workspaceTitleInput').evaluate('e=>e.blur()')
    arm_failure(page);row(page,nodes[0]).locator('button.danger').click()
    page.wait_for_function('window.__held === true')
    row(page,nodes[2]).locator('.nodeTitlePreview').click()
    later=row(page,nodes[2]).locator('textarea.nodeTitle')
    later.fill('Later title must survive')
    page.wait_for_timeout(450)
    page.evaluate('window.__rejectMutation()')
    page.wait_for_timeout(200)
    assert later.input_value()=='Later title must survive'
    page.locator('.workspaceTitleInput').click()
    page.locator('.workspaceTitleInput').evaluate('e=>e.blur()')
    row(page,nodes[0]).locator('.nodeTitlePreview').wait_for(state='visible')
    assert row(page,nodes[2]).locator('textarea.nodeTitle').input_value()=='Later title must survive'
    # A failed move returning after a workspace switch must not restore A over B either.
    row(page,nodes[1]).locator('.nodeTitlePreview').click()
    arm_failure(page)
    row(page,nodes[1]).locator('textarea.nodeTitle').press('Tab')
    page.wait_for_function('window.__held === true')
    switch(page,b,other);page.evaluate('window.__rejectMutation()')
    page.wait_for_timeout(300)
    assert row(page,other).count()==1 and row(page,nodes[0]).count()==0
    switch(page,a,nodes[0])


def recovery_check(page, directory):
    # A single glob star stops at '/'. Also block the staged uploads used
    # above 32 MiB so this local round trip cannot change later tests' server data.
    page.route('**/api/sync*', lambda route: route.abort())
    page.route('**/api/sync/**', lambda route: route.abort())
    page.locator('.syncIndicator').click()
    with page.expect_download() as info:
        page.get_by_role('button',name='下载备份').click()
    small=Path(directory)/'initial.json';info.value.save_as(small)
    data=json.loads(small.read_text())
    target=next(n for n in data['local']['nodes'] if n['parent_id'] is not None)
    target['body']='R'*(33*1024*1024)
    large=Path(directory)/'large.json';large.write_text(json.dumps(data,ensure_ascii=False))
    assert large.stat().st_size>32*1024*1024
    page.locator('.syncIndicator').click()
    page.once('dialog', lambda dialog: dialog.accept())
    page.locator('input[aria-label="恢复备份文件"]').set_input_files(large)
    page.get_by_role('button',name='下载备份').wait_for()
    page.wait_for_function("!document.querySelector('.syncActionRow')?.disabled",timeout=60000)
    assert page.locator('.syncDetails [role="alert"]').filter(has_text='恢复文件超过').count()==0
    with page.expect_download(timeout=60000) as info:
        page.get_by_role('button',name='下载备份').click()
    exported=Path(directory)/'roundtrip.json';info.value.save_as(exported)
    restored=json.loads(exported.read_text())
    assert next(n for n in restored['local']['nodes'] if n['id']==target['id'])['body']==target['body']


def update_check(browser, base, original_worker):
    context=browser.new_context(viewport={'width':1440,'height':1000})
    try:
        page=context.new_page();page.goto(base)
        page.locator('.nodeRow').first.wait_for()
        page.evaluate('navigator.serviceWorker.ready')
        page.reload();page.wait_for_function('navigator.serviceWorker.controller !== null')
        second=context.new_page();second.goto(base);second.locator('.nodeRow').first.wait_for()
        worker=ROOT/'dist/web/sw.js'
        worker.write_text(original_worker+'\n// Explicit update regression '+str(time.time())+'\n')
        page.bring_to_front()
        page.evaluate('async()=>{const r=await navigator.serviceWorker.ready;await r.update()}')
        page.wait_for_function('async()=>(await navigator.serviceWorker.ready).waiting!==null')
        page.locator('.syncIndicator').click()
        page.get_by_role('button',name='保存并更新应用').click()
        page.get_by_role('alert').filter(has_text='其他标签页').wait_for()
        assert page.evaluate('!document.getElementById("root").inert')
        assert page.evaluate('async()=>(await navigator.serviceWorker.ready).waiting!==null')
        second.close()
        with page.expect_navigation(wait_until='domcontentloaded'):
            page.get_by_role('button',name='保存并更新应用').click()
        page.locator('.nodeRow').first.wait_for()
        assert page.evaluate('async()=>(await navigator.serviceWorker.ready).waiting===null')
    finally:
        (ROOT/'dist/web/sw.js').write_text(original_worker)
        context.close()


def sync_with_offline_browser_flag(browser, base, node):
    context = browser.new_context()
    context.add_init_script("Object.defineProperty(Navigator.prototype, 'onLine', {get: () => false})")
    try:
        page = context.new_page()
        page.goto(base)
        preview = row(page, node).locator('.nodeTitlePreview')
        preview.wait_for(state='visible', timeout=10000)
        assert page.evaluate('navigator.onLine') is False

        # Several reconnects during one in-flight request need just one
        # trailing sync. Hold only the first response until all are queued.
        assert page.evaluate("""async () => {
          await navigator.locks.request('openoutliner-sync', () => {})
          const original = window.fetch
          let count = 0, started, release
          const first = new Promise(resolve => { started = resolve })
          const gate = new Promise(resolve => { release = resolve })
          window.fetch = async (...args) => {
            if (String(args[0]).startsWith('/api/sync?') && ++count === 1) {
              started()
              await gate
            }
            return original(...args)
          }
          try {
            dispatchEvent(new Event('online'))
            await Promise.race([first, new Promise((_, reject) => setTimeout(() => reject(Error('missing sync')), 8000))])
            for (let i = 0; i < 4; i++) dispatchEvent(new Event('online'))
            release()
            await navigator.locks.request('openoutliner-sync', () => {})
            return count
          } finally {
            release()
            window.fetch = original
          }
        }""") == 2

        title = 'Synced while the browser reports offline'
        with page.expect_response(lambda response: '/api/sync?' in response.url and
                                   response.request.method == 'POST' and response.ok, timeout=10000):
            preview.click()
            row(page, node).locator('textarea.nodeTitle').fill(title)
            page.locator('.workspaceTitleInput').click()

        assert request(base, f'/api/nodes/{node["id"]}')['title'] == title
        page.locator('.syncIndicator').click()
        expect(page.locator('.syncStatusRow [role="status"]')).to_have_text('已同步')
        with page.expect_response(lambda response: '/api/sync?' in response.url and response.ok, timeout=5000):
            page.evaluate("window.dispatchEvent(new Event('offline'))")
        expect(page.locator('.syncStatusRow [role="status"]')).to_have_text('已同步')
    finally:
        context.close()


def database_recovery(browser, base, node):
    original = request(base, '/api/sync')
    with browser.new_context(service_workers='block', viewport={'width': 390, 'height': 740}) as context:
        page = context.new_page()
        calls = []
        page.on('request', lambda req: calls.append(req.method) if '/api/sync' in req.url else None)
        page.add_init_script("""{
          const open = IDBFactory.prototype.open;
          IDBFactory.prototype.open = function(name, ...args) {
            if (name !== 'openoutliner-offline-v1') return open.call(this, name, ...args);
            const req = {error: new DOMException('Internal error opening backing store', 'UnknownError')};
            setTimeout(() => req.onerror(), 0);
            return req;
          };
          const id = 'openoutliner-draft-v1:old:node:title';
          localStorage.setItem(id, JSON.stringify({id, nodeId:'node', field:'title', value:'unsaved', expected:'', owner:'old'}));
        }""")
        page.goto(base)
        expect(page.get_by_role('heading', name='无法读取本机数据')).to_be_visible()
        expect(page.locator('details')).to_contain_text('UnknownError')
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.screenshot(path=str(ARTIFACTS/'database-recovery.png'))
        page.evaluate("window.dispatchEvent(new Event('focus'))")
        with page.expect_download() as result:
            page.get_by_text('导出可读草稿', exact=False).click()
        assert json.loads(result.value.path().read_text())['drafts'][0]['value'] == 'unsaved'
        assert not calls
        page.route('**/api/sync', lambda route: route.fulfill(json={**original, 'revision': 'wrong'}), times=1)
        page.get_by_text('检查云端数据').click()
        expect(page.get_by_text('云端快照为空或校验失败', exact=False)).to_be_visible()
        assert not page.evaluate("localStorage.getItem('openoutliner-active-store')")
        page.get_by_text('检查云端数据').click()
        restore = page.get_by_text('从云端重建本机数据库')
        page.once('dialog', lambda dialog: dialog.dismiss())
        restore.click()
        expect(restore).to_be_enabled()
        assert not page.evaluate("localStorage.getItem('openoutliner-active-store')")
        page.evaluate("""() => {
          const add = IDBObjectStore.prototype.add;
          IDBObjectStore.prototype.add = function(...args) {
            IDBObjectStore.prototype.add = add;
            throw new DOMException('No space', 'QuotaExceededError');
          };
        }""")
        page.once('dialog', lambda dialog: dialog.accept())
        restore.click()
        expect(page.get_by_text('本机存储空间不足', exact=False)).to_be_visible()
        assert not page.evaluate("localStorage.getItem('openoutliner-active-store')")
        with page.expect_download() as result:
            page.get_by_text('下载云端备份').click()
        assert json.loads(result.value.path().read_text())['local'] == original['data']
        page.once('dialog', lambda dialog: dialog.accept())
        restore.click()
        row(page, node).wait_for(state='visible', timeout=10000)
        assert page.evaluate("localStorage.getItem('openoutliner-active-store')")
        assert 'POST' not in calls

    with browser.new_context(service_workers='block') as context:
        page = context.new_page()
        page.goto(base)
        row(page, node).wait_for(state='visible')
        stale = context.new_page()
        stale.goto(base)
        row(stale, node).wait_for(state='visible')
        stale.evaluate("navigator.locks.request('openoutliner-sync', () => {})")
        # Damage the actual SQLite payload in IndexedDB while leaving the other records readable.
        page.evaluate("""() => new Promise(resolve => {
          const open = indexedDB.open('openoutliner-offline-v1');
          open.onsuccess = () => {
            const tx = open.result.transaction('state', 'readwrite'), store = tx.objectStore('state');
            const get = store.get('current');
            get.onsuccess = () => store.put({...get.result, bytes:new Uint8Array([1,2,3])}, 'current');
            tx.oncomplete = () => {open.result.close();resolve()};
          };
        })""")
        page.reload()
        expect(page.get_by_role('alert')).to_contain_text('SQLite')
        with page.expect_download() as result:
            page.get_by_text('导出本机数据或原始 SQLite 文件').click()
        assert result.value.path().read_bytes() == bytes([1,2,3])
        with page.expect_download() as result:
            page.get_by_text('导出本机基准和历史版本').click()
        assert json.loads(result.value.path().read_text())['local'] == original['data']
        calls = []
        page.on('request', lambda req: calls.append(req.method) if '/api/sync' in req.url else None)
        backup = {'format': 'openoutliner-recovery-v1', 'local': original['data']}
        picker = page.locator('input[type=file]')
        picker.set_input_files({'name': 'bad.json', 'mimeType': 'application/json', 'buffer': b'{bad'})
        expect(page.get_by_text('备份不是有效', exact=False)).to_be_visible()
        assert not page.evaluate("localStorage.getItem('openoutliner-active-store')")
        page.once('dialog', lambda dialog: dialog.accept())
        picker.set_input_files({'name': 'copy.json', 'mimeType': 'application/json',
                                'buffer': json.dumps(backup).encode()})
        row(page, node).wait_for(state='visible', timeout=10000)
        stale.locator('.syncIndicator').click()
        expect(stale.get_by_role('alert')).to_contain_text('其他窗口已切换数据库')
        stale.close()
        page.reload()
        # Wait for the real sidebar: the loading screen has a temporary
        # sync button that disappears when local verification finishes.
        row(page, node).wait_for(state='visible')
        page.locator('.sidebar .syncIndicator').click()
        expect(page.get_by_role('status')).to_contain_text('已暂停同步')
        page.evaluate("window.dispatchEvent(new Event('focus'))")
        assert not calls
        page.get_by_text('核对云端版本').click()
        page.get_by_text('查看冲突记录').click()
        page.get_by_text('改用整套版本').click()
        expect(page.get_by_text('采用本机，备份云端')).to_be_visible()
        assert calls == ['GET']
        assert page.evaluate("""() => new Promise(resolve => {
          const req = indexedDB.open('openoutliner-offline-v1');
          req.onsuccess = () => {
            const get = req.result.transaction('state').objectStore('state').get('current');
            get.onsuccess = () => resolve(Array.from(get.result.bytes));
          };
        })""") == [1,2,3]
    assert request(base, '/api/sync')['revision'] == original['revision']


def retry_local_startup(browser, base, node):
    context = browser.new_context(service_workers='block')
    context.add_init_script("""(() => {
      const open = IDBFactory.prototype.open;
      let failNext = true;
      IDBFactory.prototype.open = function(name, ...args) {
        if (name !== 'openoutliner-offline-v1' || !failNext) return open.call(this, name, ...args);
        failNext = false;
        const request = {};
        setTimeout(() => request.onerror(), 0);
        return request;
      };
    })()""")
    try:
        page = context.new_page()
        allow_runtime_download = False
        successful_requests = []

        def load_wasm(route):
            if allow_runtime_download:
                successful_requests.append(route.request.url)
                route.continue_()
            else:
                route.fulfill(status=503)

        page.route('**/*.wasm', load_wasm)
        page.goto(base)
        expect(page.get_by_role('alert')).to_contain_text('无法加载本机数据库模块 (503)')
        page.evaluate("navigator.locks.request('openoutliner-sync', () => {})")
        allow_runtime_download = True
        page.evaluate("window.dispatchEvent(new Event('focus'))")
        row(page, node).locator('.nodeTitlePreview').wait_for(state='visible')
        assert len(successful_requests) == 1
    finally:
        context.close()


def sync_committed_edit_despite_draft_failure(browser, base, first, second):
    context = browser.new_context()
    try:
        page = context.new_page()
        page.goto(base)
        row(page, first).locator('.nodeTitlePreview').wait_for(state='visible')
        pattern = '**/api/sync*'
        page.route(pattern, lambda route: route.abort())

        def edit(node, title):
            row(page, node).locator('.nodeTitlePreview').click()
            row(page, node).locator('textarea.nodeTitle').fill(title)
            page.locator('.workspaceTitleInput').click()

        title = 'Committed independently of the broken draft'
        edit(first, title)
        page.locator('.syncIndicator').click()
        expect(page.get_by_role('status')).to_contain_text('待同步')
        page.get_by_role('button', name='关闭备份与恢复').click()
        page.evaluate("""() => {
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function(value, key) {
            if (this.name === 'state' && key === 'current' &&
                new TextDecoder().decode(value.bytes).includes('Draft blocked by quota')) {
              this.transaction.abort();
              throw new DOMException('Draft save rejected', 'QuotaExceededError');
            }
            return put.apply(this, arguments);
          };
        }""")
        edit(second, 'Draft blocked by quota')
        page.locator('.syncIndicator').click()
        expect(page.get_by_role('alert')).to_contain_text('Draft save rejected')
        page.evaluate("navigator.locks.request('openoutliner-sync', () => {})")
        with page.expect_response(lambda response: '/api/sync?' in response.url and
                                   response.request.method == 'POST' and response.ok, timeout=20000):
            page.unroute(pattern)
            page.evaluate("window.dispatchEvent(new Event('focus'))")
        assert request(base, f'/api/nodes/{first["id"]}')['title'] == title
        assert request(base, f'/api/nodes/{second["id"]}')['title'] == second['title']
    finally:
        context.close()


def failed_attachment_cannot_replace_archive(browser, base, first, second):
    context = browser.new_context()
    try:
        page = context.new_page()
        page.goto(base)
        row(page, first).locator('.nodeTitlePreview').wait_for(state='visible')
        before = request(base, '/api/sync')
        changed = before['data']
        changed['nodes'] = [node for node in changed['nodes'] if node['id'] != second['id']]
        archive = {
            'format': 'openoutliner-recovery-v1', 'local': changed,
            'editorDrafts': [{'nodeId': first['id'], 'field': 'title', 'expected': first['title'],
                              'value': 'Attachment', 'updatedAt': '2026-01-01T00:00:00.000Z'}],
            'pendingCreations': [{'id': str(uuid4()), 'owner': 'imported', 'parentId': second['parentId'],
                                  'position': 0, 'initialTitle': 'Creation', 'title': 'Creation',
                                  'body': '', 'version': 'imported', 'updatedAt': '2026-01-01T00:00:00.000Z'}]
        }
        page.evaluate("""() => {
          const write = Storage.prototype.setItem;
          Storage.prototype.setItem = function(key, value) {
            if (key.startsWith('openoutliner-recovery-create-v1:')) {
              throw new DOMException('Recovery attachment rejected', 'QuotaExceededError');
            }
            return write.call(this, key, value);
          };
        }""")
        page.locator('.syncIndicator').click()
        page.once('dialog', lambda dialog: dialog.accept())
        page.locator('input[aria-label="恢复备份文件"]').set_input_files({
            'name': 'restore.json', 'mimeType': 'application/json', 'buffer': json.dumps(archive).encode()
        })
        expect(page.get_by_role('alert')).to_contain_text('Recovery attachment rejected')
        assert page.evaluate("!Object.keys(localStorage).some(key => key.startsWith('openoutliner-recovery-'))")
        page.evaluate("navigator.locks.request('openoutliner-sync', () => {})")
        with page.expect_response(lambda response: '/api/sync?' in response.url and response.ok, timeout=20000):
            page.evaluate("window.dispatchEvent(new Event('focus'))")
        assert request(base, '/api/sync')['revision'] == before['revision']
        row(page, second).locator('.nodeTitlePreview').wait_for(state='visible')
    finally:
        context.close()


def deletion_check(browser, base):
    import urllib.request
    from browser_smoke import READ_STATE

    keep = request(base, '/api/workspaces', {'name': 'Surviving phone workspace'})
    anchor = request(base, '/api/nodes', {'parentId': keep['rootNodeId'], 'title': 'Anchor'})
    workspace = request(base, '/api/workspaces', {'name': 'Removed branch'})
    nodes = [request(base, '/api/nodes', {'parentId': workspace['rootNodeId'], 'title': title})
             for title in ['Restore just this', 'Leave archived']]
    contexts = [browser.new_context(service_workers='block', is_mobile=True, has_touch=True),
                browser.new_context(service_workers='block'), browser.new_context(service_workers='block')]

    def sync(page):
        page.context.set_offline(False)
        page.evaluate("""async () => {
          await navigator.locks.request('openoutliner-sync', () => {})
          window.dispatchEvent(new Event('online'))
          await navigator.locks.request('openoutliner-sync', () => {})
        }""")
        return page.evaluate(READ_STATE)

    try:
        paused, normal, edited = [c.new_page() for c in contexts]
        for page in (paused, normal, edited):
            page.goto(base)
            switch(page, workspace, nodes[0])
            sync(page)
            page.context.set_offline(True)
        target = row(edited, nodes[1])
        target.locator('.nodeTitlePreview').click()
        edited.evaluate("""() => {window.saved = new Promise(resolve =>
          window.addEventListener('outliner-draft-saved', () => resolve(true), {once:true}))}""")
        target.locator('textarea.nodeTitle').fill('Unsynced edit')
        target.locator('textarea.nodeTitle').blur()
        edited.evaluate("() => window.saved")
        with urllib.request.urlopen(urllib.request.Request(
                base + '/api/workspaces/' + workspace['id'], method='DELETE')) as r:
            assert r.status == 200
        cloud = request(base, '/api/sync')
        state = sync(normal)
        assert not state.get('conflict') and state['revision'] == cloud['revision']
        # Simulate upgrading from a server without a log. The pending pair
        # must survive restart and a newer server revision.
        paused.route('**/api/sync/deletions', lambda route: route.fulfill(status=404))
        assert sync(paused).get('conflict')
        switch(paused, keep, anchor)
        paused.set_viewport_size({'width': 390, 'height': 780})
        row(paused, anchor).locator('.nodeTitlePreview').tap()
        paused.locator('textarea.nodeTitle:focus').evaluate('el => el.setSelectionRange(el.value.length, el.value.length)')
        paused.keyboard.press('Enter')
        paused.keyboard.insert_text('手机暂停期间新增')
        new_row = paused.locator('.nodeRow:not([data-node-id^="temp-"]):has(textarea.nodeTitle:focus)')
        expect(new_row.locator('textarea.nodeTitle')).to_have_value('手机暂停期间新增')
        phone_id = new_row.get_attribute('data-node-id')
        new_row.locator('textarea.nodeTitle').blur()
        assert sync(paused).get('conflict')
        assert not any(n['id'] == phone_id for n in request(base, '/api/sync')['data']['nodes'])
        desktop = request(base, '/api/nodes', {'parentId': keep['rootNodeId'], 'title': 'Desktop addition'})
        request(base, '/api/workspaces', {'name': 'New on another device'})
        paused.unroute('**/api/sync/deletions')
        # Lose the first upload acknowledgement. A retry must preserve the
        # same phone ID, the other device's addition and both local archives.
        def drop_ack(route):
            if route.request.method == 'POST':
                assert route.fetch().ok
                route.abort()
            else:
                route.continue_()
        paused.route('**/api/sync?*', drop_ack)
        with paused.expect_event('requestfailed', predicate=lambda r: '/api/sync?' in r.url and r.method == 'POST', timeout=10000):
            paused.reload()
        paused.unroute('**/api/sync?*', drop_ack)
        paused.locator('#sidebar-system-workspaces').wait_for(state='attached')
        state = sync(paused)
        assert not state.get('conflict') and state['revision'] == request(base, '/api/sync')['revision']
        current = request(base, '/api/sync')['data']
        assert [n['title'] for n in current['nodes'] if n['id'] == phone_id] == ['手机暂停期间新增']
        assert any(n['id'] == desktop['id'] for n in current['nodes'])
        assert not any(w['id'] == workspace['id'] for w in current['workspaces'])
        assert paused.evaluate("""id => new Promise(resolve => {
          const open = indexedDB.open('openoutliner-offline-v1')
          open.onsuccess = () => {
            const range = IDBKeyRange.bound('conflict-copy:', 'conflict-copy:\\uffff')
            const get = open.result.transaction('state').objectStore('state').getAll(range)
            get.onsuccess = () => {
              open.result.close()
              resolve(get.result.length >= 4 && get.result.some(c =>
                c.data.nodes.some(n => n.id === id && n.title === '手机暂停期间新增')))
            }
          }
        })""", phone_id)
        assert sync(edited).get('conflict')
        edited.get_by_role('button', name='冲突记录', exact=True).click()
        expect(edited.locator('.recoveryItems')).to_contain_text('Unsynced edit')
        edited.locator('.recoveryItems label').filter(has_text='Unsynced edit').click()
        edited.once('dialog', lambda dialog: dialog.accept())
        edited.get_by_text('合并并保留所选').click()
        expect(edited.locator('.conflictPage [role=status]')).to_contain_text('已合并')
        assert not sync(edited).get('conflict')
        current = request(base, '/api/sync')['data']
        assert not any(n['id'] == nodes[0]['id'] for n in current['nodes'])
        assert any(n['title'] == 'Unsynced edit' for n in current['nodes'])
        sync(normal)
        normal.get_by_role('button', name='冲突记录', exact=True).click()
        normal.get_by_text('历史记录 · 1').click()
        normal.get_by_text('从本机版本逐项恢复').click()
        normal.locator('.recoveryItems label').filter(has_text='Restore just this').click()
        normal.once('dialog', lambda dialog: dialog.accept())
        normal.get_by_text('恢复所选').click()
        expect(normal.locator('.conflictPage [role=status]')).to_contain_text('已恢复')
        assert not sync(normal).get('conflict')
        data = request(base, '/api/sync')['data']
        assert any(n['title'] == 'Restore just this' for n in data['nodes'])
        assert any(n['title'] == 'Unsynced edit' for n in data['nodes'])
        assert any(w['name'] == 'New on another device' for w in data['workspaces'])
    finally:
        for context in contexts:
            context.close()


def offline_replica_check(browser, base):
    workspace = request(base, '/api/workspaces', {'name': 'Independent devices'})
    nodes = [request(base, '/api/nodes', {'parentId': workspace['rootNodeId'], 'title': f'Original {i}'})
             for i in range(3)]
    devices = [browser.new_context(service_workers='block') for _ in nodes]

    def edit(page, index, title):
        target = row(page, nodes[index])
        target.locator('.nodeTitlePreview').click()
        page.evaluate("""() => { window.saved = new Promise(resolve =>
            window.addEventListener('outliner-draft-saved', e => resolve(e.detail.value), {once: true})) }""")
        target.locator('textarea.nodeTitle').fill(title)
        # Background refresh waits until the active editor loses focus.
        target.locator('textarea.nodeTitle').blur()
        page.wait_for_function("async title => await window.saved === title", arg=title, timeout=10000)

    def sync(page):
        page.context.set_offline(False)
        page.evaluate("""async () => {
          await navigator.locks.request('openoutliner-sync', () => {})
          window.dispatchEvent(new Event('online'))
          await navigator.locks.request('openoutliner-sync', () => {})
        }""")

    def stored(page):
        return page.evaluate("""() => new Promise((resolve, reject) => {
          const open = indexedDB.open('openoutliner-offline-v1')
          open.onerror = () => reject(open.error)
          open.onsuccess = () => {
            const get = open.result.transaction('state').objectStore('state').get('current')
            get.onerror = () => reject(get.error)
            get.onsuccess = () => {
              const {revision, conflict} = get.result
              open.result.close()
              resolve({revision, conflict: !!conflict})
            }
          }
        })""")

    try:
        pages = [device.new_page() for device in devices]
        for page in pages:
            page.goto(base)
            page.locator('#sidebar-system-workspaces').wait_for()
            switch(page, workspace, nodes[0])
            sync(page)
            page.context.set_offline(True)
        before = request(base, '/api/sync')['revision']
        for i, page in enumerate(pages):
            edit(page, i, f'Offline {i}')
        assert request(base, '/api/sync')['revision'] == before
        for i in (2, 0, 1):
            sync(pages[i])
        revision = request(base, '/api/sync')['revision']
        for page in pages:
            sync(page)
            assert stored(page)['revision'] == revision
            for i, node in enumerate(nodes):
                expect(row(page, node).locator('.nodeTitlePreview')).to_have_text(f'Offline {i}')

        first, second, third = pages
        first.context.set_offline(True)
        second.context.set_offline(True)
        edit(first, 0, 'First device')
        edit(second, 0, 'Conflicting title')
        edit(second, 1, 'Another pending change')
        sync(first)
        sync(second)
        assert stored(second)['conflict']
        assert request(base, '/api/nodes/' + nodes[1]['id'])['title'] == 'Offline 1'
        edit(second, 2, 'Edited while paused')
        # Pending versions must survive a restart before any choice is made.
        second.reload()
        second.locator('.sidebar .syncIndicatorAttention').wait_for()
        second.locator('.sidebar .syncIndicator').click()
        second.get_by_text('查看冲突记录').click()
        expect(second.get_by_text('选用本机')).to_be_visible()
        expect(second.locator('.conflictField pre').filter(has_text='Conflicting title')).to_be_visible()
        second.get_by_text('改用整套版本').click()
        second.once('dialog', lambda dialog: dialog.dismiss())
        second.get_by_text('采用本机，备份云端').click()
        assert stored(second)['conflict']
        second.get_by_text('改用整套版本').click()
        second.screenshot(path=str(ARTIFACTS/'conflict-desktop.png'))
        second.set_viewport_size({'width': 390, 'height': 800})
        second.get_by_text('选用云端').click()
        assert second.locator('.conflictPage').evaluate('e => e.scrollWidth <= e.clientWidth')
        second.screenshot(path=str(ARTIFACTS/'conflict-mobile.png'))
        merge = second.get_by_text('合并并保留双方版本')
        # Simulate a quota failure at commit. No choice or partial write
        # should clear the conflict or change the database.
        second.evaluate("""() => {
          const put = IDBObjectStore.prototype.put
          IDBObjectStore.prototype.put = function(value, key) {
            if (key === 'current') {
              IDBObjectStore.prototype.put = put
              throw new DOMException('Test quota', 'QuotaExceededError')
            }
            return put.apply(this, arguments)
          }
        }""")
        merge.click()
        expect(second.locator('.conflictPage [role=alert]')).to_contain_text('Test quota')
        assert stored(second)['conflict']
        merge.click()
        expect(second.get_by_text('没有待处理的冲突')).to_be_visible()
        sync(second)
        sync(first)
        sync(third)
        revision = request(base, '/api/sync')['revision']
        for page in [first, third]:
            expect(row(page, nodes[0]).locator('.nodeTitlePreview')).to_have_text('First device')
            expect(row(page, nodes[1]).locator('.nodeTitlePreview')).to_have_text('Another pending change')
            expect(row(page, nodes[2]).locator('.nodeTitlePreview')).to_have_text('Edited while paused')
            assert stored(page)['revision'] == revision
        state = stored(second)
        assert not state['conflict'] and state['revision'] == revision
        second.reload()
        second.get_by_role('button', name='Open sidebar').click()
        second.get_by_role('button', name='冲突记录', exact=True).click()
        second.get_by_text('历史记录 · 1').click()
        for side, title in [('本机', 'Conflicting title'), ('云端', 'First device'), ('处理前的本机', 'Conflicting title')]:
            with second.expect_download() as result:
                second.get_by_text(f'下载{side}版本').click()
            data = json.loads(result.value.path().read_text())
            assert data['format'] == 'openoutliner-recovery-v1'
            backup = {node['id']: node['title'] for node in data['local']['nodes']}
            assert backup[nodes[0]['id']] == title
            if side == '本机':
                assert backup[nodes[1]['id']] == 'Another pending change'
                assert backup[nodes[2]['id']] == 'Offline 2'
            if side == '处理前的本机':
                assert backup[nodes[2]['id']] == 'Edited while paused'

        # Round-trip the full backup on a different device. Imported copies
        # are history only and must not reactivate or upload a conflict.
        with second.expect_download() as result:
            second.get_by_text('下载完整备份').click()
        full = result.value.path().read_bytes()
        third.context.set_offline(True)
        third.locator('.sidebar .syncIndicator').click()
        third.once('dialog', lambda dialog: dialog.accept())
        third.locator('.syncPanel input[type=file]').set_input_files({
            'name': 'full.json', 'mimeType': 'application/json', 'buffer': full
        })
        third.wait_for_function('''() => new Promise(resolve => {
          const open = indexedDB.open('openoutliner-offline-v1')
          open.onsuccess = () => {
            const range = IDBKeyRange.bound('conflict-copy:', 'conflict-copy:\\uffff')
            const count = open.result.transaction('state').objectStore('state').count(range)
            count.onsuccess = () => { open.result.close(); resolve(count.result === 3) }
          }
        })''', timeout=10000)
        third.get_by_role('button', name='关闭备份与恢复').click()
        third.get_by_role('button', name='冲突记录', exact=True).click()
        third.get_by_text('历史记录 · 1').click()
        expect(third.get_by_text('下载处理前的本机版本')).to_be_visible()
        assert not stored(third)['conflict']
    finally:
        for device in devices:
            device.close()


def incremental_check(browser, base):
    # Run last so other cases can exercise the monolithic legacy format.
    workspace = request(base, '/api/workspaces', {'name': 'Block persistence'})
    target = request(base, '/api/nodes', {'parentId': workspace['rootNodeId'], 'title': 'Original'})
    request(base, '/api/nodes', {'parentId': workspace['rootNodeId'], 'title': 'Payload', 'body': 'x' * 1500000})
    with browser.new_context(service_workers='block') as context:
        page = context.new_page()
        page.add_init_script("""
          window.writes = []
          window.engines = []
          const post = Worker.prototype.postMessage
          Worker.prototype.postMessage = function(message, ...args) {
            if (message.task === 'storedMutation') {
              const receive = ({data}) => {
                if (data.id !== message.id) return
                this.removeEventListener('message', receive)
                engines.push(data.result?.engine ?? 'sqljs')
              }
              this.addEventListener('message', receive)
            }
            return post.call(this, message, ...args)
          }
          window.saved = []
          window.failures = []
          addEventListener('outliner-draft-saved', e => saved.push(e.detail.value))
          addEventListener('outliner-draft-error', e => failures.push(e.detail.error.message))
          const put = IDBObjectStore.prototype.put
          IDBObjectStore.prototype.put = function(value, key) {
            if (this.name === 'state') {
              writes.push(key)
              if (window.rejectHead && key === 'current') {
                throw new DOMException('Simulated full disk', 'QuotaExceededError')
              }
            }
            return put.apply(this, arguments)
          }
        """)
        page.goto(base)
        switch(page, workspace, target)
        page.evaluate("navigator.locks.request('openoutliner-sync', () => {})")
        context.route('**/api/sync**', lambda route: route.abort())
        head = """() => new Promise((resolve, reject) => {
          const open = indexedDB.open('openoutliner-offline-v1', 1)
          open.onsuccess = () => {
            const db = open.result, tx = db.transaction('state')
            const req = tx.objectStore('state').get('current')
            tx.oncomplete = () => { db.close(); resolve(req.result) }
            tx.onabort = () => reject(tx.error)
          }
        })"""
        original = page.evaluate(head)
        assert original['format'] == 'sqlite-blocks-v1' and 'bytes' not in original
        title = row(page, target).locator('textarea.nodeTitle')
        page.evaluate("window.writes = []")
        title.focus()
        page.keyboard.press('End')
        page.keyboard.type(' typing')
        page.keyboard.insert_text('连续输入')
        title.blur()
        expected = 'Original typing连续输入'
        page.wait_for_function("text => saved.includes(text)", arg=expected)
        assert page.evaluate("engines.at(-1)") == 'opfs'
        state = page.evaluate(head)
        assert state['metadata'] == original['metadata'] and state['generation'] != original['generation']
        writes = page.evaluate('writes')
        blocks = [key for key in writes if isinstance(key, list) and key[0] == 'sqlite-block']
        assert 0 < len(blocks) < len(original['versions']) and 'sqlite-metadata' not in writes, writes
        # Fail after the block puts, before the new head. The worker must
        # forget the speculative image and the local journal must survive.
        page.evaluate("window.rejectHead = true")
        title.focus()
        title.fill('Retry this edit')
        title.blur()
        page.wait_for_function("failures.some(e => e.includes('Simulated full disk'))")
        assert page.evaluate("engines.at(-1)") == 'opfs'
        assert page.evaluate(head) == state
        assert 'Retry this edit' not in page.evaluate('saved')
        assert page.evaluate("""Object.keys(localStorage).some(k =>
          k.startsWith('openoutliner-draft-v1:') && JSON.parse(localStorage[k]).value === 'Retry this edit')""")
        second = context.new_page()
        second.goto(base)
        switch(second, workspace, target)
        expect(row(second, target).locator('textarea.nodeTitle')).to_have_value(expected)
        # Reload the journal owner. Replay must preserve the new value and
        # create a readable, committed database for an independent client.
        page.reload()
        page.wait_for_function("saved.includes('Retry this edit')")
        second.reload()
        switch(second, workspace, target)
        expect(row(second, target).locator('textarea.nodeTitle')).to_have_value('Retry this edit')
        replayed = page.evaluate(head)
        assert replayed['generation'] != state['generation']
        second.close()
        context.unroute('**/api/sync**')
        page.evaluate("""async () => {
          await navigator.locks.request('openoutliner-sync', () => {})
          window.dispatchEvent(new Event('online'))
          await navigator.locks.request('openoutliner-sync', () => {})
        }""")
        assert request(base, '/api/nodes/' + target['id'])['title'] == 'Retry this edit'
        synced = page.evaluate(head)
        assert synced['metadata'] != replayed['metadata']
        assert synced['versions'] == replayed['versions']
        # A missing native module after an update must still permit editing
        # the same committed data and reopening it in an OPFS-capable worker.
        context.route('**/api/sync**', lambda route: route.abort())
        context.route('**/assets/sqlite3-*.wasm', lambda route: route.abort())
        page.reload()
        switch(page, workspace, target)
        title.focus()
        title.fill('Saved without native SQLite')
        title.blur()
        page.wait_for_function("saved.includes('Saved without native SQLite')")
        assert page.evaluate("engines.at(-1)") == 'sqljs'
        context.unroute('**/assets/sqlite3-*.wasm')
        page.reload()
        switch(page, workspace, target)
        expect(title).to_have_value('Saved without native SQLite')
        title.focus()
        title.fill('Reconciled after fallback')
        title.blur()
        page.wait_for_function("saved.includes('Reconciled after fallback')")
        assert page.evaluate("engines.at(-1)") == 'opfs'
        assert not page.evaluate('failures')


def run():
    with tempfile.TemporaryDirectory(prefix='oo-remaining-') as directory, socket.socket() as probe:
        probe.bind(('127.0.0.1',0));port=probe.getsockname()[1];probe.close()
        base=f'http://127.0.0.1:{port}'
        env=dict(os.environ,OPENOUTLINER_HOST='127.0.0.1',OPENOUTLINER_PORT=str(port),OPENOUTLINER_DB=str(Path(directory)/'test.sqlite'),NODE_ENV='test')
        env.pop('OPENOUTLINER_PASSWORD',None)
        with (ARTIFACTS/'remaining-server.log').open('w') as log:
            server=subprocess.Popen(['node','dist/backend/server/index.js'],cwd=ROOT,env=env,stdout=log,stderr=subprocess.STDOUT)
            try:
                for _ in range(100):
                    try:request(base,'/api/health');break
                    except OSError:time.sleep(.1)
                a=request(base,'/api/workspaces')[0]
                b=request(base,'/api/workspaces',{'name':'Other regression workspace'})
                other=request(base,'/api/nodes',{'parentId':b['rootNodeId'],'title':'Workspace B must remain visible'})
                nodes=[request(base,'/api/nodes',{'parentId':a['rootNodeId'],'title':title}) for title in ['First copy line','Second copy line','Third copy line']]
                cases=[('**Hello** world','world',10),('See [docs](https://example.com) next','next',32),('{{color:red}}Title{{/color}} tail','tail',29),('**😀中文** tail','中文',4)]
                mapped=[(request(base,'/api/nodes',{'parentId':a['rootNodeId'],'title':title}),word,offset) for title,word,offset in cases]
                with sync_playwright() as p:
                    options={'executable_path':os.environ['OO_CHROMIUM_PATH']} if os.environ.get('OO_CHROMIUM_PATH') else {}
                    browser=p.chromium.launch(**options)
                    try:
                        for theme in ['light','dark']:
                            context=browser.new_context(viewport={'width':1440,'height':1000},permissions=['clipboard-read','clipboard-write'])
                            context.add_init_script(f"try {{ localStorage.setItem('openoutliner-theme',{json.dumps(theme)}) }} catch {{}}")
                            context.tracing.start(screenshots=True,snapshots=True,sources=True)
                            page=context.new_page();errors=[];page.on('pageerror',lambda error:errors.append(str(error)))
                            try:
                                page.goto(base);row(page,nodes[0]).locator('.nodeTitlePreview').wait_for(state='visible')
                                page.evaluate('document.fonts.ready')
                                editor_checks(page,a,b,nodes,other,mapped)
                                assert not errors,errors
                                page.screenshot(path=str(ARTIFACTS/f'remaining-{theme}.png'))
                                print(f'PASS {theme}: real Markdown caret mapping, keyboard copy, delayed deletion/move failure after workspace switch, preservation of later title edits',flush=True)
                                if theme=='light':
                                    before = request(base, '/api/sync')['revision']
                                    recovery_check(page,directory)
                                    assert request(base, '/api/sync')['revision'] == before
                                    print('PASS actual browser recovery: import and re-export above 32 MiB',flush=True)
                            except Exception:
                                page.screenshot(path=str(ARTIFACTS/f'remaining-{theme}-failure.png'))
                                (ARTIFACTS/f'remaining-{theme}-debug.json').write_text(json.dumps(page.evaluate("""() => ({
                                  events:window.__pointerLog, active:document.activeElement?.outerHTML,
                                  selected:[...document.querySelectorAll('.nodeRow[data-selected="true"]')].map(n=>n.dataset.nodeId),
                                  errorBar:document.querySelector('.errorBar')?.textContent,
                                  held:window.__held, injected:window.__injectedFailure?.message,
                                  alerts:[...document.querySelectorAll('[role="alert"]')].map(n=>n.textContent)
                                })"""),ensure_ascii=False))
                                raise
                            finally:
                                context.tracing.stop(path=str(ARTIFACTS/f'remaining-{theme}-trace.zip'));context.close()
                        offline_editor_check(browser, base, b, other)
                        print('PASS offline worker reload, workspace switch and first knowledge edit', flush=True)
                        unavailable_worker_check(browser, base, nodes[0])
                        print('PASS durable edit with database worker blocked', flush=True)
                        original=(ROOT/'dist/web/sw.js').read_text()
                        update_check(browser,base,original)
                        print('PASS actual service worker: multi-client activation refused; single-client explicit update reloads safely',flush=True)
                        sync_with_offline_browser_flag(browser, base, nodes[0])
                        print('PASS automatic sync with a reachable server and a false browser online flag', flush=True)
                        database_recovery(browser, base, nodes[0])
                        retry_local_startup(browser, base, nodes[0])
                        sync_committed_edit_despite_draft_failure(browser, base, nodes[0], nodes[1])
                        failed_attachment_cannot_replace_archive(browser, base, nodes[0], nodes[2])
                        print('PASS transient storage startup, draft failure isolation, and atomic recovery', flush=True)
                        system_drop_check(browser, base)
                        print('PASS offline outline drops onto all System lists', flush=True)
                        deletion_check(browser, base)
                        print('PASS verified deletions, paused replica upgrade, edit conflicts and selective recovery', flush=True)
                        offline_replica_check(browser, base)
                        print('PASS three offline devices, atomic conflict and recovery backup', flush=True)
                        mobile_touch_check(browser, base)
                        print('PASS mobile scrolling, tap to edit, long-press drag and dismissible login', flush=True)
                        incremental_check(browser, base)
                        print('PASS OPFS edits, quota rollback, cross-tab replay, SQL.js fallback and reconciliation', flush=True)
                    finally:browser.close()
            finally:
                server.terminate()
                try:server.wait(timeout=5)
                except subprocess.TimeoutExpired:server.kill();server.wait()

if __name__=='__main__':run()
