"""Full-app smoke tests against a disposable local server/database, never a live deployment.

Run after `npm run build` with Python Playwright 1.57.0 and Chromium installed.
No production notes, passwords or hosted URLs are used.
"""
from __future__ import annotations
import base64
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = Path(os.environ.get("OO_BROWSER_ARTIFACTS", tempfile.mkdtemp(prefix="oo-browser-results-"))).resolve()
ARTIFACTS.mkdir(parents=True, exist_ok=True)


def request(base: str, path: str, data=None):
    req = urllib.request.Request(base + path, data=json.dumps(data).encode() if data is not None else None,
                                 headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=5) as response:
        return json.load(response)


READ_STATE = """() => new Promise((resolve,reject) => {
 const open=indexedDB.open('openoutliner-offline-v1',1);
 open.onerror=()=>reject(open.error);
 open.onsuccess=()=>{
  const db=open.result,tx=db.transaction('state'),get=tx.objectStore('state').get('current');
  get.onsuccess=()=>resolve(get.result);get.onerror=()=>reject(get.error);
  tx.oncomplete=()=>db.close();
 };
})"""


def check_knowledge(page, node):
    row = page.locator(f'.nodeRow[data-node-id="{node["id"]}"]')
    row.locator(".nodeTitlePreview").click(button="right")
    page.get_by_role("menuitem", name="Add Knowledge").click()
    editor = page.get_by_role("dialog", name="知识编辑器")
    expect(editor.get_by_role("heading")).to_have_count(0)
    expect(editor.get_by_role("button", name="保存", exact=True)).to_have_count(0)
    expect(editor.get_by_role("button", name="分屏")).to_have_count(0)
    handle = editor.get_by_role("separator", name="调整知识编辑器宽度")
    edge = handle.bounding_box()
    start_x, start_y = edge["x"] + edge["width"] / 2, edge["y"] + edge["height"] / 2
    viewport = page.viewport_size
    initial = editor.bounding_box()
    initial_width = initial["width"]
    assert initial["y"] == 20 and initial["x"] + initial_width == viewport["width"] - 20
    assert initial["height"] < viewport["height"] / 2
    page.mouse.move(start_x, start_y)
    page.mouse.down()
    page.mouse.move(start_x - 100, start_y, steps=5)
    page.mouse.up()
    expect(editor).to_have_css("width", f"{initial_width + 100:g}px")
    handle.press("ArrowRight")
    resized_width = f"{initial_width + 84:g}px"
    expect(editor).to_have_css("width", resized_width)
    editor.get_by_role("textbox", name="标题").fill("Updated title")
    content = editor.get_by_role("textbox", name="内容")
    content.fill("\n".join(f"Line {i}" for i in range(10)))
    medium = editor.bounding_box()
    assert initial["height"] < medium["height"] < viewport["height"] * .8 and medium["y"] == initial["y"]
    content.fill("\n".join(f"Line {i}" for i in range(80)))
    expect(editor).to_have_css("height", f"{viewport['height'] * .8:g}px")
    toolbar_y = editor.get_by_role("toolbar").bounding_box()["y"]
    assert editor.locator(".knowledgeBody").evaluate("el => { el.scrollTop = el.scrollHeight; return el.scrollTop > 0 }")
    assert editor.get_by_role("toolbar").bounding_box()["y"] == toolbar_y
    content.fill("First fact")
    expect(editor).to_have_css("height", f"{initial['height']:g}px")
    content.press("ControlOrMeta+a")
    editor.get_by_role("button", name="粗体").click()
    expect(content.locator("strong")).to_have_text("First fact")
    # Autosave is observable while the drawer is still open.
    expect(row.locator(".knowledgeAnswer strong")).to_have_text("First fact")
    expect(editor.get_by_role("status")).to_have_text("已自动保存")
    content.locator("strong").click()
    content.press("ControlOrMeta+ArrowRight")
    content.press("Enter")
    png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=")
    editor.locator('input[type="file"]').set_input_files({"name": "diagram.png", "mimeType": "image/png", "buffer": png})
    expect(content.get_by_role("img", name="diagram.png")).to_be_visible()
    # A text selection that ends outside the drawer must leave it open.
    inside = content.bounding_box()
    outside_x = editor.bounding_box()["x"] - 20
    page.mouse.move(inside["x"] + 15, inside["y"] + 15)
    page.mouse.down()
    page.mouse.move(outside_x, inside["y"] + 15, steps=5)
    page.mouse.up()
    expect(editor).to_be_visible()
    editor.get_by_role("textbox", name="标题").fill("Final title")
    panel = editor.bounding_box()
    page.mouse.click(panel["x"] + 30, panel["y"] + panel["height"] + 10)
    expect(editor).to_have_count(0)
    row.get_by_role("button", name="折叠知识内容").click()
    expect(row.locator(".knowledgeAnswer")).to_have_count(0)
    page.reload()
    row.get_by_role("button", name="展开知识内容").click()
    row.get_by_role("region", name="知识内容").press("F2")
    expect(editor).to_have_css("width", resized_width)
    page.set_viewport_size({"width": 375, "height": 700})
    expect(editor).to_have_css("width", "359px")
    assert editor.bounding_box()["y"] == 8
    page.set_viewport_size(viewport)
    expect(editor).to_have_css("width", resized_width)
    handle.dblclick()
    expect(editor).to_have_css("width", f"{initial_width:g}px")
    expect(editor.get_by_role("textbox", name="标题")).to_have_value("Final title")
    expect(content.locator("strong")).to_have_text("First fact")
    expect(content.get_by_role("img", name="diagram.png")).to_be_visible()
    content.press("Escape")
    expect(editor).to_have_count(0)


def check_selected_outline_actions(page, selection, translation_route):
    rows = [page.locator(f'.nodeRow[data-node-id="{node["id"]}"]') for node in selection]
    previews = [row.locator(".nodeTitlePreview") for row in rows]
    menu = page.get_by_role("menu", name="Outline actions")

    def action(name):
        previews[1].click(button="right")
        return menu.get_by_role("menuitem", name=name, exact=True)

    previews[0].click()
    previews[-1].click(modifiers=["Shift"])
    for row in rows:
        expect(row).to_have_attribute("data-selected", "true")

    copy = action("Copy")
    expect(menu.get_by_role("menuitem", name="Convert to workspace")).to_be_disabled()
    copy.click()
    assert page.evaluate("navigator.clipboard.readText()") == "\n".join(node["title"] for node in selection)

    translations = {
        selection[0]["title"]: "Review the agenda.\nPrepare the handouts.",
        selection[-1]["title"]: "Confirm the seating.\nSend the invitations."
    }
    sent = []

    def translate(route):
        payload = route.request.post_data_json
        assert set(payload) == {"text"}
        text = payload["text"]
        sent.append(text)
        if len(sent) == 1:
            route.fulfill(status=502, json={"error": "The translation provider returned HTTP 502."})
        else:
            route.fulfill(json={"text": translations.get(text, text)})

    page.unroute(translation_route)
    page.route(translation_route, translate)
    action("Translation2Eng").click()
    page.get_by_text("Translation failed for 1 of 2 selected titles.", exact=False).wait_for(state="visible")
    expect(rows[0].locator("textarea.nodeTitle")).to_have_value(selection[0]["title"])
    expect(rows[-1].locator("textarea.nodeTitle")).to_have_value(translations[selection[-1]["title"]])
    assert sent == [selection[0]["title"], selection[-1]["title"]]
    page.locator(".errorBar button").click()
    action("Translation2Eng").click()
    expect(rows[0].locator("textarea.nodeTitle")).to_have_value(translations[selection[0]["title"]])
    expect(page.get_by_text("Translating outline", exact=False)).to_have_count(0)
    assert sent[2:] == [selection[0]["title"], translations[selection[-1]["title"]]]

    action("Dividing line").click()
    for index in (1, 3):
        expect(rows[index].get_by_role("separator", name="Dividing line")).to_be_visible()
    expect(rows[2].get_by_role("separator")).to_have_count(0)
    action("Remove dividing line").click()
    for index in (1, 3):
        expect(rows[index].get_by_role("separator")).to_have_count(0)

    action("Split by line breaks").click()
    expect(rows[0].locator("textarea.nodeTitle")).to_have_value("Review the agenda.")
    expect(rows[-1].locator("textarea.nodeTitle")).to_have_value("Confirm the seating.")
    for text in ("Prepare the handouts.", "Send the invitations."):
        expect(page.locator(".nodeTitlePreview").get_by_text(text, exact=True)).to_be_visible()

    action("Complete").click()
    expect(page.get_by_text(f"Completed {len(rows)} outlines", exact=True)).to_be_visible()
    for row in rows:
        expect(row).to_have_count(0)
    handouts = page.locator(".nodeTitlePreview").get_by_text("Prepare the handouts.", exact=True)
    handouts.click(button="right")
    menu.get_by_role("menuitem", name="Convert to workspace").click()
    page.get_by_role("dialog", name="Convert to workspace?").get_by_role("button", name="Convert", exact=True).click()
    expect(page.get_by_role("textbox", name="Workspace title")).to_have_value("Prepare the handouts.")


def check_mobile_toolbar(browser, base, node, last):
    with browser.new_context(service_workers="block", viewport={"width": 390, "height": 710},
                             is_mobile=True, has_touch=True) as context:
        page = context.new_page()
        page.goto(base)
        row = page.locator(f'[data-node-id="{node["id"]}"]')
        editor = row.locator("textarea.nodeTitle")
        bar = page.get_by_role("toolbar", name="大纲编辑")
        indent = bar.get_by_role("button", name="缩进")
        outdent = bar.get_by_role("button", name="提升")
        row.locator(".nodeTitlePreview").wait_for()
        expect(bar).to_have_count(0)
        # Isolate this browser's changes from the other smoke checks.
        page.route("**/api/sync**", lambda route: route.abort())
        row.locator(".nodeTitlePreview").tap()
        expect(editor).to_be_focused()
        expect(outdent).to_be_disabled()
        editor.evaluate("el => el.setSelectionRange(0, 4)")
        indent.tap()
        expect(row).to_have_css("--depth", "1")
        expect(indent).to_be_disabled()
        expect(editor).to_be_focused()
        assert editor.evaluate("el => [el.selectionStart, el.selectionEnd]") == [0, 4]
        outdent.tap()
        expect(row).to_have_css("--depth", "0")
        expect(editor).to_be_focused()
        expect(page.locator(".markdownContextMenu")).to_have_count(0)
        bar.get_by_role("button", name="Bold").tap()
        title = node["title"]
        expect(editor).to_have_value(f"**{title[:4]}**{title[4:]}")
        bar.get_by_role("button", name="Bold").tap()
        expect(editor).to_have_value(title)
        bar.get_by_role("button", name="Text color").tap()
        bar.get_by_role("button", name="Blue text").tap()
        expect(editor).to_have_value("{{color:blue}}" + title[:4] + "{{/color}}" + title[4:])
        expect(editor).to_be_focused()
        # Tapping a different row at the scroll limit must survive the focus handoff.
        final = page.locator(f'[data-node-id="{last["id"]}"]')
        final.locator(".nodeTitlePreview").tap()
        expect(final.locator("textarea")).to_be_focused()
        # Emulate an overlay keyboard without shrinking the layout viewport.
        page.evaluate("""() => {
          Object.defineProperty(visualViewport, 'height', {value: 410, configurable: true})
          visualViewport.dispatchEvent(new Event('resize'))
        }""")
        page.wait_for_function("""() => {
          const bar = document.querySelector('.mobileEditToolbar').getBoundingClientRect()
          return Math.abs(bar.bottom - 410) < 1 &&
            document.activeElement.getBoundingClientRect().bottom < bar.top
        }""")
        page.screenshot(path=str(ARTIFACTS / "mobile-toolbar.png"))
        # Every Enter must move focus before the next keystroke, including
        # while the new row is transitioning from a temporary to a saved ID.
        final.locator("textarea").evaluate("el => el.setSelectionRange(el.value.length, el.value.length)")
        grid = page.locator(".contentGrid")
        previous = grid.evaluate("el => el.scrollTop")
        for i in range(6):
            page.keyboard.press("Enter")
            page.keyboard.insert_text(f"第{i}行")
            expect(page.locator("textarea.nodeTitle:focus")).to_have_value(f"第{i}行")
            page.wait_for_function("""prev => document.querySelector('.contentGrid').scrollTop > prev &&
              document.activeElement.getBoundingClientRect().bottom <
                document.querySelector('.mobileEditToolbar').getBoundingClientRect().top""", arg=previous)
            previous = grid.evaluate("el => el.scrollTop")
        # The selection can move inside a long title without a resize or an edit.
        editor = page.locator("textarea.nodeTitle:focus")
        editor.fill("\n".join(f"第{i:02}行" for i in range(34)))
        editor.press("Shift+Enter")
        page.wait_for_function("""() => document.activeElement.getBoundingClientRect().bottom <
          document.querySelector('.mobileEditToolbar').getBoundingClientRect().top""")
        for start in [0, 145, 55]:
            editor.evaluate("(el, start) => el.setSelectionRange(start, start + 4)", start)
            page.wait_for_function("""() => {
              const text = document.querySelector('.nodeTitleMeasure').firstChild
              const editor = document.activeElement
              const range = document.createRange()
              range.setStart(text, editor.selectionStart)
              range.setEnd(text, editor.selectionEnd)
              const line = range.getBoundingClientRect()
              return line.top >= 0 && line.bottom < document.querySelector('.mobileEditToolbar').getBoundingClientRect().top
            }""")
        editor.blur()
        expect(bar).to_have_count(0)
        print("PASS mobile editing, hierarchy, color, repeated Enter and selection above the keyboard", flush=True)


def check_mobile_branch_move(browser, base, parent):
    # Lifting the first child after a large branch moves it outside the virtual window.
    children = [request(base, "/api/nodes", {"parentId": parent["id"], "title": f"Child {i}"})
                for i in range(60)]
    with browser.new_context(viewport={"width": 390, "height": 720}, is_mobile=True,
                             has_touch=True, service_workers="block") as context:
        page = context.new_page()
        page.goto(base)
        row = page.locator(f'[data-node-id="{children[0]["id"]}"]')
        row.locator(".nodeTitlePreview").tap()
        editor = row.locator("textarea")
        editor.evaluate("el => el.setSelectionRange(1, 4)")
        bar = page.get_by_role("toolbar", name="大纲编辑")
        bar.get_by_role("button", name="提升").tap()
        expect(row).to_have_css("--depth", "0")
        expect(editor).to_be_focused()
        page.set_viewport_size({"width": 844, "height": 390})
        bar.get_by_role("button", name="缩进").tap()
        expect(row).to_have_css("--depth", "1")
        expect(editor).to_be_focused()
        assert editor.evaluate("el => [el.selectionStart, el.selectionEnd]") == [1, 4]
        print("PASS mobile branch move across the virtual window and rotation", flush=True)


def check_append(browser, base, last):
    # Delay the real data lock so typing into the optimistic row is deterministic.
    with browser.new_context(service_workers="block", viewport={"width": 390, "height": 800},
                             is_mobile=True, has_touch=True) as context:
        page = context.new_page()
        page.goto(base)
        source = page.locator(f'[data-node-id="{last["id"]}"] .nodeTitle')
        source.wait_for(state="attached")
        page.evaluate("""() => new Promise(ready => navigator.locks.request('openoutliner-sync',
            () => new Promise(release => { window.releaseSync = release; ready() })))""")
        page.evaluate("""() => {
            window.saves = 0
            addEventListener('outliner-data-changed', () => window.saves++)
        }""")
        for text, saves in [("", 1), ("追加时输入中文", 3)]:
            source.evaluate("el => { el.focus(); el.setSelectionRange(el.value.length, el.value.length) }")
            page.evaluate("""() => new Promise(ready => navigator.locks.request('openoutliner-data',
                () => new Promise(release => { window.releaseData = release; ready() })))""")
            page.keyboard.press("Enter")
            temp = page.locator('.nodeRow[data-node-id^="temp-"]')
            temp.wait_for(state="attached")
            node_id = temp.get_attribute("data-node-id")[5:]
            if text:
                temp.locator(".nodeTitle").fill(text)
            page.evaluate("window.releaseData()")
            source = page.locator(f'[data-node-id="{node_id}"] .nodeTitle')
            expect(source).to_have_value(text)
            page.wait_for_function("""() => !Object.keys(localStorage).some(
                key => key.startsWith('openoutliner-create-v1:'))""")
            assert page.evaluate("window.saves") == saves
        page.route("**/api/sync**", lambda route: route.abort())
        page.reload()
        expect(source).to_have_value("追加时输入中文")
        print("PASS mobile append commits once and preserves text typed before creation returns", flush=True)


def run():
    if not (ROOT / "dist/backend/server/index.js").exists():
        raise RuntimeError("Run npm run build before the browser tests.")
    with tempfile.TemporaryDirectory(prefix="oo-smoke-db-") as tmp, socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        base = f"http://127.0.0.1:{port}"
        env = dict(os.environ, OPENOUTLINER_HOST="127.0.0.1", OPENOUTLINER_PORT=str(port),
                   OPENOUTLINER_DB=str(Path(tmp) / "isolated.sqlite"), NODE_ENV="test")
        env.pop("OPENOUTLINER_PASSWORD", None)
        with (ARTIFACTS / "server.log").open("w") as log:
            server = subprocess.Popen(["node", "dist/backend/server/index.js"], cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT)
            try:
                for _ in range(100):
                    if server.poll() is not None:
                        raise RuntimeError("Disposable server exited; see server.log")
                    try:
                        request(base, "/api/health")
                        break
                    except (OSError, urllib.error.URLError):
                        time.sleep(.1)
                else:
                    raise RuntimeError("Disposable server did not become healthy")
                workspace = request(base, "/api/workspaces")[0]
                nodes = [request(base, "/api/nodes", {"parentId": workspace["rootNodeId"], "title": title}) for title in
                         ["Reliability first title for selection", "Reliability second title", "Reliability third title"]]
                blank = request(base, "/api/nodes", {"parentId": workspace["rootNodeId"], "title": ""})
                with_notes = request(base, "/api/nodes", {"parentId": workspace["rootNodeId"], "title": "", "body": "Speaker notes"})
                foreign = request(base, "/api/nodes", {
                    "parentId": workspace["rootNodeId"], "title": "请确认会议时间。", "body": "Local meeting notes"
                })
                selection = [request(base, "/api/nodes", {"parentId": workspace["rootNodeId"], **row}) for row in [
                    {"title": "请检查议程。\n请准备讲义。"},
                    {"title": ""},
                    {"title": "", "body": "Keep these notes"},
                    {"title": ""},
                    {"title": "请确认座位。\n请发送邀请。"}
                ]]
                with sync_playwright() as p:
                    browser = p.chromium.launch(executable_path=os.getenv("OO_CHROMIUM_PATH"))
                    try:
                        check_mobile_toolbar(browser, base, nodes[1], selection[-1])
                        check_append(browser, base, selection[-1])
                        for theme in ["light", "dark"]:
                            context = browser.new_context(viewport={"width": 1440, "height": 1000},
                                                          permissions=["clipboard-read", "clipboard-write"])
                            context.add_init_script(f"localStorage.setItem('openoutliner-theme', {json.dumps(theme)});")
                            context.tracing.start(screenshots=True, snapshots=True, sources=True)
                            page = context.new_page()
                            errors = []
                            page.on("pageerror", lambda error: errors.append(str(error)))
                            try:
                                page.goto(base)
                                row = page.locator(f'.nodeRow[data-node-id="{nodes[0]["id"]}"]')
                                row.locator('.nodeTitlePreview').wait_for(state="visible")
                                page.evaluate("document.fonts.ready")
                                assert page.title(), "Missing page title"
                                assert page.locator("vite-error-overlay").count() == 0
                                # Parent workspace names are bold; selecting a leaf alone changes no weight.
                                weights = page.evaluate("""() => {
                                  const source = document.querySelector('.workspaceItem.active > input');
                                  if (!source) return null;
                                  const original = source.parentElement;
                                  const clone = original.cloneNode(true);
                                  clone.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none';
                                  document.body.appendChild(clone);
                                  try {
                                    const weight = (isParent, isActive) => {
                                      clone.classList.toggle('hasChildren', isParent);
                                      clone.classList.toggle('active', isActive);
                                      return getComputedStyle(clone.querySelector('input')).fontWeight;
                                    };
                                    return {
                                      parentActive: weight(true, true),
                                      parentInactive: weight(true, false),
                                      leafActive: weight(false, true),
                                      leafInactive: weight(false, false)
                                    };
                                  } finally { clone.remove(); }
                                }""")
                                assert weights == {
                                    "parentActive": "750", "parentInactive": "750",
                                    "leafActive": "400", "leafInactive": "400"
                                }, f"Workspace parent/leaf weights differ in {theme}: {weights}"
                                # Comments note height persists across selection changes and reloads.
                                notes = page.locator('.notesAlert textarea.nodeNotes')
                                if notes.count() == 0:
                                    row.locator('.nodeTitlePreview').click()
                                notes.wait_for(state="visible")
                                assert notes.evaluate("e=>getComputedStyle(e).resize") == "vertical"
                                height = 312 if theme == "light" else 348
                                notes.evaluate("(e, height) => { e.style.height = height + 'px'; }", height)
                                page.wait_for_function(
                                    "height => localStorage.getItem('openoutliner.comments-notes-height:v1') === String(height)",
                                    arg=height
                                )
                                other_row = page.locator(f'.nodeRow[data-node-id="{nodes[1]["id"]}"]')
                                other_row.locator('.nodeTitlePreview').click()
                                notes.wait_for(state="visible")
                                assert abs(notes.evaluate("e=>e.getBoundingClientRect().height") - height) <= 1, "Comments height lost on node switch"
                                page.reload()
                                row.locator('.nodeTitlePreview').wait_for(state="visible")
                                notes.wait_for(state="visible")
                                assert abs(notes.evaluate("e=>e.getBoundingClientRect().height") - height) <= 1, "Comments height lost on reload"
                                preview = row.locator('.nodeTitlePreview')
                                bounds = preview.bounding_box()
                                assert bounds
                                x, y = bounds["x"] + 13, bounds["y"] + bounds["height"] / 2
                                page.mouse.move(x, y); page.mouse.down()
                                page.mouse.move(x + 80, y, steps=12); page.mouse.up()
                                editor = row.locator('textarea.nodeTitle')
                                selected = editor.evaluate("e=>[e.selectionStart,e.selectionEnd]")
                                assert selected[1] > selected[0], "Single-title drag did not select characters"
                                page.mouse.move(1350, 900)
                                assert editor.evaluate("e=>[e.selectionStart,e.selectionEnd]") == selected, "Mouse exit collapsed selection"
                                # Native focused-editor selection remains available.
                                editor.press("Home"); editor.press("Shift+ArrowRight")
                                assert editor.evaluate("e=>e.selectionEnd>e.selectionStart")
                                page.locator('.workspaceTitleInput').click()
                                for start, end in [(0, 2), (2, 0)]:
                                    source = page.locator(f'.nodeRow[data-node-id="{nodes[start]["id"]}"] .nodeTitlePreview')
                                    target = page.locator(f'.nodeRow[data-node-id="{nodes[end]["id"]}"] .nodeTitlePreview')
                                    a, b = source.bounding_box(), target.bounding_box()
                                    assert a and b
                                    page.mouse.move(a["x"] + 15, a["y"] + a["height"]/2); page.mouse.down()
                                    page.mouse.move(b["x"] + 80, b["y"] + b["height"]/2, steps=18); page.mouse.up()
                                    page.mouse.move(1350, 900)
                                    page.wait_for_function("ids=>ids.every(id=>document.querySelector(`[data-node-id=\"${id}\"]`)?.dataset.selected==='true')", arg=[n["id"] for n in nodes])
                                    for node in nodes:
                                        selected_row=page.locator(f'.nodeRow[data-node-id="{node["id"]}"]')
                                        assert selected_row.evaluate("e=>getComputedStyle(e).backgroundColor") == 'rgba(0, 0, 0, 0)'
                                page.screenshot(path=str(ARTIFACTS / f"selection-{theme}.png"))
                                assert not errors, errors
                                # Sidebar workspace-name text selection matches content-title selection.
                                selection_colors = page.evaluate("""() => {
                                  const sidebar = document.querySelector('.workspaceItem.active > input');
                                  const content = document.querySelector('.nodeRow .nodeTitle');
                                  if (!sidebar || !content) return null;
                                  sidebar.focus();
                                  sidebar.select();
                                  return {
                                    selected: sidebar.selectionEnd - sidebar.selectionStart,
                                    length: sidebar.value.length,
                                    sidebar: getComputedStyle(sidebar, '::selection').backgroundColor,
                                    content: getComputedStyle(content, '::selection').backgroundColor
                                  };
                                }""")
                                assert selection_colors, "Active workspace name or outline title missing"
                                assert selection_colors["length"] > 0
                                assert selection_colors["selected"] == selection_colors["length"], "Workspace name was not selected"
                                assert selection_colors["sidebar"] == selection_colors["content"], (
                                    f"Sidebar and content text selection colors differ in {theme}: {selection_colors}")
                                # Hovering the content-area workspace heading must not paint a background.
                                heading = page.locator('.workspaceTitleInput')
                                heading.hover()
                                assert heading.evaluate("e=>getComputedStyle(e).backgroundColor") == 'rgba(0, 0, 0, 0)', (
                                    f"Content heading gained a hover background in {theme}")
                                # Control order: title, count, date, (tags), delete.
                                primary_row = page.locator(f'.nodeRow[data-node-id="{nodes[0]["id"]}"]')
                                sibling_row = page.locator(f'.nodeRow[data-node-id="{nodes[1]["id"]}"]')
                                controls = primary_row.evaluate("""row => [...row.children]
                                  .map(element => {
                                    if (element.matches('.nodeTitleCell')) return 'title';
                                    if (element.matches('.nodeChildCount')) return 'count';
                                    if (element.matches('.nodeDateControl')) return 'date';
                                    if (element.matches('.iconButton.danger')) return 'delete';
                                    return null;
                                  }).filter(Boolean)""")
                                assert controls == ["title", "count", "date", "delete"], controls
                                preview = primary_row.locator('.nodeTitlePreview')
                                title_editor = primary_row.locator('textarea.nodeTitle')
                                base_color = preview.evaluate("e => getComputedStyle(e).color")
                                calendar_color = {"light": "rgb(25, 66, 123)", "dark": "rgb(194, 220, 255)"}[theme]
                                delete_color = {"light": "rgb(149, 94, 107)", "dark": "rgb(224, 173, 184)"}[theme]
                                primary_row.locator('.nodeDateAddButton').hover()
                                page.wait_for_function(
                                    """({id, color}) => getComputedStyle(
                                      document.querySelector(`.nodeRow[data-node-id="${id}"] .nodeTitlePreview`)
                                    ).color === color""",
                                    arg={"id": nodes[0]["id"], "color": calendar_color})
                                assert preview.evaluate("e => getComputedStyle(e).color") == calendar_color
                                assert title_editor.evaluate("e => getComputedStyle(e).color") == calendar_color
                                assert sibling_row.locator('.nodeTitlePreview').evaluate(
                                    "e => getComputedStyle(e).color") == base_color, "Another row's title changed"
                                primary_row.locator('.iconButton.danger').hover()
                                page.wait_for_function(
                                    """({id, color}) => getComputedStyle(
                                      document.querySelector(`.nodeRow[data-node-id="${id}"] .nodeTitlePreview`)
                                    ).color === color""",
                                    arg={"id": nodes[0]["id"], "color": delete_color})
                                assert preview.evaluate("e => getComputedStyle(e).color") == delete_color
                                assert title_editor.evaluate("e => getComputedStyle(e).color") == delete_color
                                page.mouse.move(1350, 900)
                                page.wait_for_function(
                                    """({id, color}) => getComputedStyle(
                                      document.querySelector(`.nodeRow[data-node-id="${id}"] .nodeTitlePreview`)
                                    ).color === color""",
                                    arg={"id": nodes[0]["id"], "color": base_color})
                                assert preview.evaluate("e => getComputedStyle(e).color") == base_color

                                # The Markdown toolbar must survive its own controls and close
                                # on the initial outside pointerdown, even on a title preview
                                # whose React handler stops event propagation.
                                title_editor.focus()
                                title_editor.press("Home")
                                title_editor.press("Shift+ArrowRight")
                                format_menu = page.get_by_role("dialog", name="Format selected text")
                                format_menu.wait_for(state="visible")
                                format_menu.get_by_role("button", name="Text color").click()
                                format_menu.get_by_role("group", name="Text colors").wait_for(state="visible")
                                format_menu.get_by_role("button", name="Text color").click()
                                target_box = sibling_row.locator('.nodeTitlePreview').bounding_box()
                                assert target_box
                                page.mouse.move(target_box["x"] + 14, target_box["y"] + target_box["height"] / 2)
                                page.mouse.down()
                                assert page.locator('.markdownContextMenu').count() == 0, (
                                    "Markdown toolbar did not dismiss on outside pointerdown")
                                page.mouse.up()
                                title_editor.focus()
                                title_editor.press("Home")
                                title_editor.press("Shift+ArrowRight")
                                format_menu.wait_for(state="visible")
                                page.evaluate("window.dispatchEvent(new Event('blur'))")
                                format_menu.wait_for(state="detached")

                                # Adding a child to a collapsed Workspace must reveal the new child.
                                parent = page.locator(f'.workspaceItem[data-workspace-drop-id="{workspace["id"]}"]')
                                children = page.locator(f'.workspaceItem[data-workspace-parent-id="{workspace["id"]}"]')
                                add_child = parent.locator('button.workspaceAddChildButton')
                                toggle = parent.locator('button.workspaceIcon')
                                if children.count() == 0:
                                    add_child.click()
                                    page.wait_for_function(
                                        """id => [...document.querySelectorAll('.workspaceItem')]
                                          .some(item => item.dataset.workspaceParentId === id)""",
                                        arg=workspace["id"])
                                # Parent title is bold whether expanded or collapsed; a leaf stays regular.
                                assert "hasChildren" in (parent.get_attribute("class") or "")
                                assert parent.locator("input").evaluate(
                                    "e => Number(getComputedStyle(e).fontWeight)") >= 600, "Parent workspace title is not bold"
                                leaf_inputs = page.locator(
                                    f'.workspaceItem[data-workspace-parent-id="{workspace["id"]}"]:not(.hasChildren) > input')
                                assert leaf_inputs.count() > 0, "Missing leaf workspace for font-weight regression"
                                assert leaf_inputs.first.evaluate(
                                    "e => Number(getComputedStyle(e).fontWeight)") == 400, "Leaf workspace title should stay regular"
                                if toggle.get_attribute("aria-expanded") == "false":
                                    toggle.click()
                                previous_child_count = children.count()
                                toggle.click()
                                page.wait_for_function(
                                    """id => {
                                      const item = [...document.querySelectorAll('.workspaceItem')]
                                        .find(item => item.dataset.workspaceDropId === id);
                                      return item?.querySelector('button.workspaceIcon')?.getAttribute('aria-expanded') === 'false';
                                    }""",
                                    arg=workspace["id"])
                                assert children.count() == 0, "Collapsed workspace still shows children"
                                add_child.click()
                                page.wait_for_function(
                                    """({id, count}) => {
                                      const items = [...document.querySelectorAll('.workspaceItem')];
                                      const parent = items.find(item => item.dataset.workspaceDropId === id);
                                      return parent?.querySelector('button.workspaceIcon')?.getAttribute('aria-expanded') === 'true'
                                        && items.filter(item => item.dataset.workspaceParentId === id).length === count;
                                    }""",
                                    arg={"id": workspace["id"], "count": previous_child_count + 1})
                                parent.locator('input').click()
                                # Force an old envelope, then verify actual app startup upgrades it atomically.
                                page.route("**/api/sync*", lambda route: route.abort())
                                page.evaluate("""() => new Promise((resolve,reject)=>{
                                  const open=indexedDB.open('openoutliner-offline-v1',1);
                                  open.onerror=()=>reject(open.error);
                                  open.onsuccess=()=>{
                                    const db=open.result,tx=db.transaction('state','readwrite'),store=tx.objectStore('state'),get=store.get('current');
                                    get.onsuccess=()=>{const state=get.result; delete state.schemaVersion; for(const n of state.base.nodes) delete n.due_date; store.put(state,'current');};
                                    tx.oncomplete=()=>{db.close();resolve();};tx.onabort=()=>reject(tx.error);
                                  };
                                })""")
                                page.reload()
                                row.locator('.nodeTitlePreview').wait_for(state="visible")
                                page.wait_for_function("""async () => {
                                  return await new Promise(resolve=>{
                                    const o=indexedDB.open('openoutliner-offline-v1',1);o.onsuccess=()=>{
                                      const db=o.result,tx=db.transaction('state'),s=tx.objectStore('state');
                                      let upgraded=false,backup=false;
                                      s.get('current').onsuccess=e=>{upgraded=e.target.result?.schemaVersion===3};
                                      s.get('before-schema-0').onsuccess=e=>{backup=Boolean(e.target.result?.bytes)};
                                      tx.oncomplete=()=>{db.close();resolve(upgraded&&backup)};
                                    };
                                  });
                                }""")
                                # Right-click uses the date-hover color and only empty outlines can become dividers.
                                preview = row.locator('.nodeTitlePreview')
                                plain_color = preview.evaluate("e => getComputedStyle(e).color")
                                menu = page.get_by_role("menu", name="Outline actions")
                                preview.click(button="right")
                                menu.wait_for(state="visible")
                                page.wait_for_function(
                                    """({id, color}) => getComputedStyle(
                                      document.querySelector(`.nodeRow[data-node-id="${id}"] .nodeTitlePreview`)
                                    ).color === color""",
                                    arg={"id": nodes[0]["id"], "color": calendar_color})
                                add_divider = menu.get_by_role("menuitem", name="Dividing line", exact=True)
                                assert add_divider.is_disabled()
                                page.keyboard.press("Escape")
                                menu.wait_for(state="detached")
                                page.wait_for_function(
                                    """({id, color}) => getComputedStyle(
                                      document.querySelector(`.nodeRow[data-node-id="${id}"] .nodeTitlePreview`)
                                    ).color === color""",
                                    arg={"id": nodes[0]["id"], "color": plain_color})
                                notes_row = page.locator(f'.nodeRow[data-node-id="{with_notes["id"]}"]')
                                notes_row.locator('.nodeTitlePreview').click(button="right")
                                assert add_divider.is_disabled()
                                page.keyboard.press("Escape")
                                menu.wait_for(state="detached")
                                blank_row = page.locator(f'.nodeRow[data-node-id="{blank["id"]}"]')
                                blank_preview = blank_row.locator('.nodeTitlePreview')
                                blank_preview.click(button="right")
                                add_divider.click()
                                divider = blank_row.get_by_role("separator", name="Dividing line")
                                divider.wait_for(state="visible")
                                assert blank_row.locator('textarea.nodeTitle').input_value() == ""
                                assert divider.evaluate("e => getComputedStyle(e).borderTopWidth") == "1px"
                                assert divider.evaluate("""line => {
                                  const preview = line.parentElement.getBoundingClientRect();
                                  const rule = line.getBoundingClientRect();
                                  return rule.width > 0 && rule.left - preview.left < 12 && preview.right - rule.right < 12 &&
                                    Math.abs((rule.top + rule.bottom) - (preview.top + preview.bottom)) < 2;
                                }"""), "The divider should span the title area of the blank row"
                                dot = blank_row.locator('.dragHandle .nodeDot')
                                page.mouse.move(1350, 900)
                                assert dot.evaluate("e => getComputedStyle(e).opacity") == "0"
                                blank_preview.hover()
                                assert dot.evaluate("e => getComputedStyle(e).opacity") == "1"
                                page.mouse.move(1350, 900)
                                assert dot.evaluate("e => getComputedStyle(e).opacity") == "0"
                                page.reload()
                                divider.wait_for(state="visible")
                                blank_preview.click(button="right")
                                menu.get_by_role("menuitem", name="Remove dividing line").click()
                                divider.wait_for(state="detached")

                                # The selected title is the only outline data sent. Failed requests keep it intact.
                                foreign_title = page.locator(f'.nodeRow[data-node-id="{foreign["id"]}"] .nodeTitlePreview')
                                translation_route = "**/api/translation/english"
                                page.route(translation_route, lambda route: route.fulfill(
                                    status=502, json={"error": "The translation provider returned HTTP 502."}))
                                foreign_title.click(button="right")
                                translate = menu.get_by_role("menuitem", name="Translation2Eng")
                                translate.click()
                                page.get_by_text("The translation provider returned HTTP 502.", exact=True).wait_for(state="visible")
                                assert foreign_title.inner_text() == foreign["title"]
                                page.locator(".errorBar button").click()

                                translated = "Please confirm the meeting time."
                                page.unroute(translation_route)
                                page.route(translation_route, lambda route: route.fulfill(json={"text": translated}))
                                foreign_title.click(button="right")
                                with page.expect_request(translation_route) as outgoing:
                                    translate.click()
                                assert outgoing.value.post_data_json == {"text": foreign["title"]}
                                foreign_title.get_by_text(translated, exact=True).wait_for(state="visible")
                                assert page.locator(".nodeNotes").input_value() == foreign["body"]
                                page.reload()
                                foreign_title.get_by_text(translated, exact=True).wait_for(state="visible")
                                check_knowledge(page, foreign)
                                check_selected_outline_actions(page, selection, translation_route)
                                assert not errors, errors
                                print(f"PASS full app / {theme}: load, character selection, native selection, forward/reverse multi-row, transparent rows, persisted schema envelope upgrade")
                            finally:
                                context.tracing.stop(path=str(ARTIFACTS / f"trace-{theme}.zip"))
                                context.close()
                        check_mobile_branch_move(browser, base, nodes[0])
                    finally:
                        browser.close()
            finally:
                server.terminate()
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server.kill(); server.wait()
    print(f"Artifacts: {ARTIFACTS}")


if __name__ == '__main__':
    run()
