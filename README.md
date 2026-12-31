# OpenOutliner

OpenOutliner is a local-first outliner for notes, tasks, and schedules, inspired by Tana and Mubu. Organize nested outlines, work offline, and optionally sync your notes across devices through a self-hosted server. It includes a calendar with Chinese holidays and lunar dates, Markdown/OPML import-export, an Android client, a CLI, and an MCP server for LLM clients.

## Features

- Calendar month and schedule views for dated outlines across workspaces, with workspace filtering, search, and links back to the original nodes.
- Chinese lunar dates, public holidays, and adjusted working days from cached calendar feeds.
- Inbox shows Today, Week, Month, Year and Life outlines in order. Select an item to open it in its original list.
- In-app reminders cover unfinished items in the six built-in lists due tomorrow or earlier, including overdue tasks.
- Optional daily WeChat notifications through Xtuis at 09:00 Beijing time, starting two days before a task is due and continuing until completion.
- Browser-local SQLite persisted in IndexedDB, offline editing, and optional authenticated self-hosted synchronization across devices.
- Conflict handling, preserved editing drafts, and downloadable/restorable JSON recovery backups.
- Android WebView client with theme-aware indent/outdent controls and system file import.
- Keyboard-first outline editing with nested nodes, collapse/expand, completion state, due dates, tags, and typed fields.
- Select-all and copy actions for outline rows, with clipboard confirmation.
- Range, additive, and drag selection for working with multiple outline nodes as one group.
- Batch indentation, dragging, deletion, and one-step undo for selected nodes while preserving their subtrees and order.
- Workspace-scoped undo/redo for outline creation, editing, movement, indentation, and deletion.
- Inline Markdown rendering in outline titles for bold, italic, strike, inline code, highlight, and links.
- A formatting toolbar appears when editing on mobile or selecting title text on desktop; pasting a URL over selected text creates a Markdown link automatically.
- Markdown keyboard shortcuts for bold, italic, strike, inline code, highlight, and clipboard links.
- Dot-based node dragging with before/inside/after drop targets and a live multi-node drag preview.
- Drag outline subtrees directly onto a workspace in the sidebar, or use the node action to convert an outline into a workspace.
- A single workspace tree with drag reordering and persistent collapse and expand states.
- Cross-workspace tag results, including opening matching nodes in their source workspace.
- Responsive web UI with resizable desktop panels, a mobile workspace switcher, and a collapsible comments panel.
- Virtualized outline rendering for large node lists.
- Local SQLite storage by default, with no hosted service required.
- Light/dark/system theme support and workspace icon customization.
- Markdown and OPML import/export for outline portability through the API, CLI, and MCP server. The web toolbar imports Markdown/OPML and exports OPML.
- CLI and MCP entry points for automation and LLM clients.

## Quick Start

```bash
npm install
npm run dev
```

- Web app: `http://127.0.0.1:5173`
- API server: `http://127.0.0.1:4317`
- Default database: `./data/openoutliner.sqlite`
- Required Node version: `>=26.0.0`; use Node 26 LTS (`nvm use`).

Development mode does not register the offline Service Worker. To test offline reopening, use a production build:

```bash
npm run build
npm start
```

Open `http://127.0.0.1:4317` while online first and let the app finish caching. For access from other devices, use HTTPS and follow the [deployment guide](deploy/README.md).

## Web Usage

- Use `Enter` on an empty row to create and focus the next row.
- Use `Enter` inside a title to split it at the caret. At the beginning of a non-empty title, it inserts a new row before the complete outline and keeps its subtree together.
- Use `Tab` and `Shift+Tab` to indent and outdent a single node.
- On mobile, tap a title to show the toolbar above the keyboard. **缩进** moves the node and its children under the previous sibling. **提升** moves the branch up one level, immediately after its parent. The Android client keeps its native buttons for these actions. The outline scrolls to keep new rows and the current text selection visible above the toolbar.
- Use `ArrowUp` and `ArrowDown` to move focus through the outline.
- Use the dot next to a node title to drag it before, inside, or after another node.
- Drag a node's dot onto a workspace in the left sidebar to move its complete subtree there. Selected nodes move together, and the destination is highlighted before dropping.
- Use the row's `…` menu to convert an outline into a workspace. The menu appears when the row is hovered.
- Use the toolbar undo/redo buttons or `Ctrl/Cmd+Z` and `Ctrl/Cmd+Shift+Z` (`Ctrl+Y` is also supported for redo).
- Click a tag pill to view matching nodes across all workspaces.

### Multi-Selection

- Use `Ctrl/Cmd+A` to select outline rows, including when an outline title is focused.
- Use the row menu's **Copy** action, or `Ctrl/Cmd+C` when outline rows rather than title text are selected, to copy the selection as text.
- `Shift+click` selects a continuous range.
- `Ctrl/Cmd+click` adds or removes individual nodes from the selection.
- Drag across the empty area of outline rows to select a range with the mouse.
- Press `Tab` to indent the selected group together under the nearest valid previous outline.
- Drag the dot on any selected row to move the selected group while preserving order and nested content.
- Click the delete button on any selected row, or press `Delete`, to remove the group in one batch.
- Use `Undo` to restore the entire deleted group, including subtrees, original order, and the multi-selection.

### Markdown In Titles

- Select title text to format it with bold, italic, strike, inline code, highlight, or text color. On mobile, tap a style with no selection to insert paired markers and type between them.
- Copy a URL, select existing title text, and paste. OpenOutliner converts it to `[selected text](URL)`; ordinary text still pastes normally.
- `Ctrl/Cmd+B`: bold.
- `Ctrl/Cmd+I`: italic.
- `Ctrl/Cmd+Alt+X`: strike (`Ctrl/Cmd+Shift+X` is also supported).
- `Ctrl/Cmd+E`: inline code.
- `Ctrl/Cmd+Shift+H`: highlight.
- `Ctrl/Cmd+K`: create a Markdown link from the current clipboard value.
- `Ctrl/Cmd+click` a rendered title link to open it.
- Click `?` in the toolbar to view the shortcut reference.

### Workspaces

- Create top-level and nested workspaces in the sidebar’s **Workspaces** tree. Existing folders become workspaces and keep their children.
- Drag a workspace by its leading icon to move it before, inside, or after another workspace.
- The leading icon shows a text file for a workspace without children and an open or closed folder for a workspace with children. Click the folder icon to expand or collapse the branch. The app remembers its state after reload.
- Deleting a workspace permanently deletes all nested sub-workspaces and their outlines.
- Moving an outline to another workspace preserves its subtree and opens the destination workspace with the moved outline selected.
- On touchscreens, swipe to scroll and tap a title to edit. To drag, hold a workspace icon or an outline dot for 400 ms before moving.
- On mobile, drag an outline to the left edge to reveal the workspace sidebar, then drop it onto the destination workspace.
- In the outline context menu, **Copy** and **Complete** act on the selection. **Dividing line** applies to eligible empty rows, and **Split by line breaks** applies to titles with two or more non-empty lines. **Convert to workspace** requires one selected outline.

### Translate An Outline

Right-click an outline and choose **Translation2Eng** to replace its title with an English translation. To translate several titles, select the outlines and open the menu on any selected row. OpenOutliner sends each selected title with text to the configured provider and saves each result as a local edit.

Configure an OpenAI-compatible Chat Completions provider in the server environment or the project's ignored `.env.local` file. Set `OPENOUTLINER_TRANSLATION_BASE_URL` to its API base URL (usually ending in `/v1`), `OPENOUTLINER_TRANSLATION_MODEL` to the model ID, and `OPENOUTLINER_TRANSLATION_API_KEY` to the provider key.

## Calendar And Reminders

- Assign a due date to an outline to include it in the calendar.
- Switch between **Month** and **Schedule**, filter by workspace, or search scheduled titles, notes, and workspace names.
- Click a scheduled item to open its source outline. Completed items remain visible with a completed style.
- The global reminders list gathers unfinished items due tomorrow or earlier in Inbox, Today, Week, Month, Year and Life. These are in-app reminders, not guaranteed background push notifications.
- Optional WeChat reminders run on the backend independently of the browser. Set `XTUIS_TOKEN` on the server to enable one daily digest at 09:00 in `Asia/Shanghai`, including unfinished tasks due within two days and overdue tasks in the same six built-in lists. Completed/deleted tasks and tasks without a due date are excluded. See [WeChat reminder configuration](deploy/README.md#微信到期提醒虾推啥).
- Lunar dates, holidays, and make-up working days come from [ChinaCalendar](https://github.com/yangh9/ChinaCalendar) feeds. Existing cached data remains available if a feed cannot refresh; initial retrieval requires a network connection.

## Version and Build Identification

The CLI reads its version from `package.json`. The sidebar omits version and build information. The web app uses build identifiers internally to detect updates.

## Offline, Sync, And Backups

The web app runs outline operations against a local SQLite database saved in IndexedDB. After the first successful load and production app-cache setup, supported browsers can reopen and edit offline.

For active databases of at least 1 MiB, the next full save can switch local storage to 64 KiB blocks. Normal edits then commit only changed SQLite blocks and their version map in one transaction. A failed commit leaves the previous version intact and keeps the editing draft available for retry. The server database and JSON recovery format are unchanged.

On supported browsers, the dedicated database worker maintains a SQLite WASM connection to an exclusive OPFS file. This working copy can use about one additional database image of disk space. During ordinary edits SQLite writes pages directly to OPFS. Only the affected blocks cross back to the page for the IndexedDB transaction. The editor acknowledges a draft only after that transaction commits.

The worker verifies committed block versions before reuse and reconciles file contents against IndexedDB when opening a connection. Interrupted writes and stale files cannot replace the committed database on restart. SQL.js handles unsupported browsers, unavailable file handles, older storage formats and full-image operations such as recovery. The OPFS file alone is not a backup. Use the app's JSON export for recovery.

**Before downgrading**, export a recovery backup from the updated app. Older builds cannot read the block format. If a stale tab reports missing local data after an update, close it and reopen the current build without clearing site storage.

Optional self-hosting adds password-protected access and synchronization between your devices. Independent record/field changes merge automatically; conflicting edits pause synchronization for review. The **备份与恢复** (Backup and recovery) panel lets you download all workspaces as a JSON recovery backup, restore a backup, review retained editing drafts, and open **冲突记录** (Conflict history).

- **System → 冲突记录** shows pending conflicts and local history. When possible, choose the title, note or knowledge text per field and merge unrelated edits. Structural conflicts require reviewing both versions. Whole-dataset replacement can overwrite unrelated edits.
- The original local and server snapshots are stored on the affected device alongside the paused state in one transaction. A further local version is retained if you edit while paused. Download individual versions or a complete recovery backup before clearing device storage. Imported copies appear in history without restarting old conflicts.
- This is a personal, single-dataset service, not a multi-user workspace with isolated accounts.
- Sync is not guaranteed while the page is closed or the device is asleep. Recent compatible revisions use checksum-verified delta responses; old or missing checkpoints fall back to full snapshots. Common row updates avoid full database replacement. The server's bounded revision window is memory-only. Uploads above 32 MiB are staged in 4 MiB chunks, checked by SHA-256 and committed atomically (up to 256 MiB and 100,000 changed records). Interrupted uploads do not partially change the database.
- Undo history is local to each device and is reset when remote changes are applied. Before applying changed remote data, the browser retains the latest three automatic recovery snapshots; explicit restore and conflict backups are not rotated.
- If a remote snapshot unexpectedly omits a live node or workspace, sync pauses for review. This guards against server rollback and permanent deletions on other devices. Delete-versus-edit conflicts also require review.
- Restoring a JSON backup replaces the entire local dataset and can propagate changes/deletions to other devices; review the confirmation before proceeding. Markdown/OPML are interchange formats, not full-fidelity backups.
- Clearing browser/app data can remove unsynced notes. Download a recovery backup before clearing data, and back up the server database separately.
- External links and remote images are not downloaded for offline use.

See the [deployment, synchronization, and recovery guide](deploy/README.md) for Docker Compose, HTTPS, storage requirements, and troubleshooting.

## Android Client

The repository includes an Android 8.0+ WebView client with keyboard-friendly indent/outdent controls, theme-aware system bars, persistent login, system file import, and external-browser links. The current release build targets the project's configured personal deployment, rather than an arbitrary server picker.

It shares the web app's local storage and sync behavior. First use needs a network connection; offline startup depends on the website cache and WebView support. The updated Android shell supports offline JSON recovery export through the system document picker, including unsynced local notes. It uses a page-scoped message port with chunk acknowledgements; no broad filesystem permissions are needed. Both the updated website and a rebuilt APK are required.

See [Android setup, build instructions, and limitations](android/README.md).

## Development

```bash
npm run typecheck
npm test
npm run test:reliability
npm run build
```

- `npm run typecheck` validates backend and web TypeScript projects.
- `npm test` runs the Vitest suite, including outline services, import/export, sync, authentication, offline caching, calendar behavior, and frontend regressions.
- `npm run build` compiles the backend and production web bundle.
- After building, run `node tests/benchmark.mjs 10000` with Node 26. The [in-memory benchmark](tests/benchmark.mjs) compares full snapshot restore with and without the parent index, unchanged server polls, eight single-node state updates, and refining a selective Chinese query. It checks results for equality and reports median timings for each operation. These ratios apply only to the measured steps.
- Use `python tests/browser_edit_benchmark.py 10000 12` after building with Python Playwright and Chromium installed. The [editing benchmark](tests/browser_edit_benchmark.py) generates notes on a temporary server, pauses background sync and repeats eight-character edits followed by blur. It reports median input handler time, time from the last input to local commit and status refresh, time from blur to save acknowledgement (`blurToSaveMs`), SQLite bytes submitted to IndexedDB, the worker mutation round trip (`mutationMs`) and the number of edits using native paging (`opfsCommits`). The sampled page heap growth excludes Worker and browser memory. The mobile profile uses a narrow touch viewport and 2× CPU throttling.
- Run `OO_COUNT_RENDERS=1 python tests/browser_edit_benchmark.py 10000 12` separately to check React 19 row renders. Each edit must update the active editor without rerendering unrelated editors. Newly mounted rows at the edge of the virtual window are counted separately. The React DevTools hook adds overhead, so leave it disabled for timing comparisons.
- After building, run `python tests/browser_scroll.py --runs 4 --slowdown 2` with Python Playwright and Chromium installed. The [mobile scroll benchmark](tests/browser_scroll.py) uses 2,400 temporary notes and three sync requests per run. Add `--formatted` to exercise mixed formatting, inline code, punctuation and links. Use `--desktop --slowdown 1` for the desktop layout and `--no-sync` for a scroll-only control on the same machine. Compare the 99th percentile, worst interval, intervals above 100 ms and total main-thread long-task duration across repeated runs.
- Run `python tests/browser_mobile_caret.py` after building with the same browser tools. The [mobile caret benchmark](tests/browser_mobile_caret.py) compares taps inside a focused editor against exhaustive glyph measurements, including soft wraps, emoji, bidirectional text and blank lines. Timings cover click handling only.
- `npm run server` runs only the backend API.
- `npm run mcp` starts the MCP server.

## CLI

```bash
npm run cli -- workspace list
npm run cli -- search "project"
npm run cli -- node create --parent <node-id> --title "New idea"
npm run cli -- export markdown --out outline.md
npm run cli -- import opml outline.opml
```

After `npm run build`, the package exposes:

```bash
openoutliner --help
openoutliner-mcp
```

## MCP

Run the MCP server locally:

```bash
npm run mcp
```

The MCP server exposes tools for workspace listing, node search/read/create/edit/move/delete, tags, fields, and Markdown/OPML import-export.

## Import And Export

- Native JSON recovery archives preserve the complete outline database: IDs, workspace/folder hierarchy, tag colors, field definitions/values, completion, dates, recycle-bin records and local undo history. Browser exports also contain retained versions and editing/creation drafts. Use Backup and Recovery in the app or `openoutliner export native --out archive.json`; CLI full restore requires `openoutliner import native archive.json --replace --backup before-restore.json` (use a new backup filename). A restored archive is never treated as a new cloud acknowledgement.
- Markdown export supports one workspace or all workspaces.
- Markdown and OPML imports can target a workspace/parent node, or create new workspaces when no target is supplied. Existing workspaces and undo history are preserved; invalid or empty imports make no changes.
- OPML export supports one workspace or all workspaces.
- OPML import preserves workspace outlines and OpenOutliner workspace icons when present.
- Empty wrapper outline nodes are skipped during OPML export/import round trips.

## Contributor Guide

See `AGENTS.md` for repository structure, coding conventions, test expectations, and commit/PR guidance.

## Data Model

OpenOutliner uses a single-parent tree with lightweight tags and typed fields. Optional self-hosted sync is implemented; full graph references and rich attachments remain outside the current scope.
