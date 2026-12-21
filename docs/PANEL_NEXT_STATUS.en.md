# Status of the move to Next.js

Where the port described in [PANEL_NEXT.en.md](PANEL_NEXT.en.md) stands. Delete this file when the switch lands.

## Done (on `feat/panel-next`)

- The foundation: the `brain/panel` package, i18n through react-i18next on the brain's catalogs, the API client, the polling and log stores, formatters, shared UI pieces, the shell (login, frame, navigation, status area, tab title and icon), the 3D viewer moved to `src/render/viewer3d.js` and wrapped for React.
- Serving: PanelServer serves the static export at `/next/` with a per-page CSP naming the page's inline scripts by sha256 (`src/panel/static.ts`, `test/panel-static.test.ts`). Checked in Chromium: no CSP violations on any ported page.
- The collector reads `panel/src` (.ts, .tsx) and reports a `_()` that would run at module load.
- `tools/brain`, `tools/live` and CI build the panel.
- Pages at parity with the old panel (screenshots in English and Chinese differ only in live data such as clock times): Knowledge (all six sub-tabs), Build (all four), Todo (the same edits read the same in both panels), Settings (all six tabs; an eleven-step flow reads the same in both), Now (idle and fixed busy scenes, at 1360 and 420 wide; slot, tooltip, keyboard, todo and command flow the same in both), Chat (at 1360 wide pixel-identical in both languages; levels, expanding, paging back and sending read the same).
- The out-of-memory kills of 20 Dec: a failing `waitFor(() => assert.equal(node, null))` in a panel test made node:assert inspect a React-rendered node to depth 1000, following React's fiber through the app. Panel tests now get `node:assert/strict` through `panel/tests/assert.ts`, which compares DOM nodes itself, and test workers have a 1.5 GB heap (`panel/tests/inspect.test.tsx`).

## In progress

Nothing: every page is ported.

## Remaining

1. Screenshot parity of every page and Settings tab in both languages, old against new.
2. The switch: `feat/panel-next-switch` (2494b58) serves the export at `/`, drops `basePath`, removes `src/panel/public/` and its browser-module tests, and updates the install and deploy docs. Rebase it onto the final branch.
3. Remove the side worktrees (keep their branches).

## How to run heavy jobs on the maintainer's machine

One at a time, each in a memory-capped scope: `systemd-run --user --scope -p MemoryMax=4G -p MemorySwapMax=0 --unit=<name> -- <command>`.
