# The web panel on Next.js

The brain's web panel, ported from hand-written browser modules (`brain/src/panel/public/`) to a Next.js app, keeping what it does and how it looks. This note is the design; `brain/panel/` is the code.

## Layout

| Path | What it is |
|---|---|
| `brain/panel/` | The panel, pnpm workspace package `@aiplayer/panel` (the brain is the workspace root, `brain/pnpm-workspace.yaml`) |
| `brain/panel/src/app/` | The one route: `layout.tsx`, `page.tsx`, and the stylesheet `panel.css`: the theme, the elements, and the parts whose look depends on their state or on what is inside them. Spacing, type and layout are Tailwind utilities in the markup, compiled at build time (`postcss.config.mjs`), so nothing is styled at run time and the CSP stays as it is |
| `brain/panel/src/shell/` | Login, the frame, the status area (`side.tsx`), navigation, hash routing, tab title and icon, the toast |
| `brain/panel/src/views/<page>/` | The six pages: now, chat, todo, knowledge, build, settings. Never `src/pages/` (that name is Next's Pages Router) |
| `brain/panel/src/components/` | Shared pieces: `ui.tsx` (badge, key-value list, field, empty/failed states, progress bar, segmented choice, sub-tabs, `ActButton`, `withLink`, ticking `Since`), `sprites.tsx` (hearts, drumsticks, player heads), `items.tsx` (item icons, slots with one Tab stop per grid, the game-style tooltip, inventory and open screen), `viewer3d.tsx` (the 3D viewer in React) |
| `brain/panel/src/lib/` | No UI: `api.ts`, `data.ts` (polling), `logstore.ts` (SSE log), `logmodel.ts` and `markdown.ts` (pure), `format.ts`, `game.ts`, `status.ts`, `store.ts`, `types.ts` |
| `brain/panel/src/i18n.ts` | i18next + react-i18next |
| `brain/panel/tests/` | Vitest, jsdom: pure modules and components |
| `brain/src/render/viewer3d.js` | The 3D viewer, moved out of `public/`: a plain ES module with no imports, bundled by the panel, served raw to the vision renderer's headless Chrome, loaded by the tests |
| `brain/src/panel/static.ts` | Serving the export and its CSP |

## Build and serve

- `next build` with `output: 'export'` writes plain files to `brain/panel/out/` (gitignored). There is no Next server process: the brain's `PanelServer` serves the files, and `/api/*`, the session cookie, the Origin check and the systemd unit are unchanged.
- One HTML page holds the whole panel. Pages are chosen by the hash, as before (`#now`, `#settings/models`, `#knowledge/guide:<page>`, the old `#models`-style addresses), so links and bookmarks keep working and the server needs no route table.
- Nothing renders until the language is known (below), so the exported HTML is an empty shell. The panel is a client app; nothing is pre-rendered that could hold inline styles or untranslated text.
- Files under `_next/static/` are content-hashed and sent with `Cache-Control: immutable`; pages with `no-cache`.
- If the export is missing the brain still runs, logs `the panel's pages are not built … run pnpm build:panel`, and answers the page with that message (503).
- The catalog stays the brain's: the panel fetches `/locales/panel.<lang>.json` at start, read from `brain/locales/zho/panel/*.po` as before.

## The CSP

The policy stays `script-src 'self'` with no `'unsafe-inline'`. An exported page has a few inline scripts of its own (the bundler's bootstrap and the React Server Components payload, `self.__next_f.push(…)`). When `PanelServer` serves an HTML file from the export it reads the file's inline `<script>` elements, hashes each with sha256, and sends that response a CSP whose `script-src` is `'self'` plus exactly those hashes (`src/panel/static.ts`, cached per file until its mtime or size changes). Every other response keeps the old policy, byte for byte. Hashes are computed at serve time rather than at build time, so they cannot drift from the file being served. `style-src 'self'` holds too: the panel sets inline styles only through the CSSOM (React's `style` prop on the client), which CSP does not restrict, and the shell HTML has no `style` attributes.

## Data and state

- The polling model is the old one: status every second, overview and todo every four, live every two seconds on the Now page and five elsewhere, nothing while the tab is hidden, an immediate refresh after an action. The log is SSE (`/api/events`) plus paging back (`/api/log?before=`).
- `lib/data.ts` and `lib/logstore.ts` are the old `data.js` and `logstore.js` with the event bus replaced by small external stores (`lib/store.ts`, read with `useSyncExternalStore`). Components re-render when what they read changes; React's diffing keeps the DOM, so an open `<details>` or a half-typed input survives a poll, which the old code did by hand (`reconcile`, `keepFocus`, the side bar's change key).
- No data library (SWR, TanStack Query): the panel's data is a handful of polled endpoints shared by every page, which is what the stores already are.
- Every request still carries `X-Panel-Lang` (`lib/api.ts`). A 401 shows the login.

## i18n

- Keys stay the English sentences, and the zho catalogs stay as they are.
- `src/i18n.ts` sets up an i18next instance with react-i18next before the first render (language: `localStorage['panel.lang']`, then the browser's languages, Chinese of any region → zho, otherwise eng; the Settings language card writes it and reloads).
- Components read text with `const { _, t } = useTranslation()`: `_('Literal sentence')` for a literal key (the collector reads it), `t(key)` for a key held in a variable. Plain functions (formatters, game words) import `_` and `t` from `@/i18n`. Tables written at module level mark keys with `N_()` and translate them with `t()` where they are shown, because nothing may call `_()` at module load: the catalog is not there yet. `pnpm translations:check` reports a module-level `_()` in `panel/src/`.
- `scripts/i18n/collect.ts` also walks `panel/src/` (`.ts`, `.tsx`), domain `panel`, with the same markers.

## Testing

- `pnpm test` runs two Vitest projects: `brain` (as before) and `panel` (`brain/panel/vitest.config.ts`, jsdom, Testing Library).
- In the panel project `node:assert/strict` resolves to `panel/tests/assert.ts`: the same assertions, except that it compares DOM nodes itself and names them when one fails. node:assert builds a failure's diff by inspecting both values to depth 1000, and a node React rendered carries React's fiber, so one failing `waitFor` on such a node grew a test worker past 16 GB. Panel test workers also run with a 1.5 GB heap, so a test that runs away fails on its own (`panel/tests/inspect.test.tsx`).
- The browser-module tests move to the panel: `logmodel`, `markdown` as pure-module tests; `i18n-panel1`/`2` as module and component tests in both languages against the real catalogs. `viewer3d` and `first-person` stay brain tests, pointed at `src/render/viewer3d.js`.
- The CSP: unit tests of the hashing and of `PanelServer` serving a page with its hashes, plus a browser check (Playwright, every page in both languages, no `securitypolicyviolation`).
- Parity: Playwright screenshots of every page and Settings tab in English and Chinese, old panel against new, with `test/panel-dev.ts --shape real`.

## Deploy

A deploy has to build the export before the brain restarts. From `brain/`:

```bash
pnpm install --frozen-lockfile   # with dev dependencies: Next, React and TypeScript are build-time only
pnpm build:panel                 # next build → panel/out
```

`tools/brain deploy` does this in its clean checkout, keeps `panel/out` in the copy, and installs only the runtime dependencies there. `pnpm dist` packs `panel/out` into the brain that the mod's jar carries, and refuses to pack when it is missing. The panel's packages are all dev dependencies, so `pnpm install --prod` in a release installs nothing for it. CI builds the panel in the brain job.

## The transition

While the port was under way the old panel stayed at `/` and the new one was served at `/next/` (Next's `basePath`) by the same brain, so both could be compared on the same data. Once every page was at parity, one commit removed `public/`, dropped the `basePath` and moved the export to `/`.

## Deliberate deviations from the owner's Next.js projects

- No React Compiler. A port should keep its behaviour exactly; the compiler can be switched on later as its own change.
- Turbopack, the Next 16 default, instead of `next build --webpack`: those projects need webpack for OpenNext on Cloudflare; a static export does not.
- i18next 27 and react-i18next 18, not peridoc's 25 and 15: the brain already uses i18next 27, and react-i18next 15 does not support it.
- Biome formats `panel/` (2 spaces, single quotes, no semicolons, matching the brain's hand formatting) where the rest of `brain/` keeps the formatter off; no tabs, to match the code around it.
- The panel's packages are dev dependencies: nothing of them runs in production.
