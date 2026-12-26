# AGENTS.md

Guidance for coding agents working on the SciSpace Research Collector extension.

## What this is

A Manifest V3 Chrome extension (Chrome 116+) that opens a side panel only on
`scispace.com` and its subdomains. It crawls SciSpace vector-search pages and paper
columns into a local IndexedDB database, and can mirror papers and global insights into
a Zotero library via the Zotero Web API. Vanilla JS, no build step, no package manager,
no bundler, no external server.

`README.md` is the user-facing spec: it documents every workflow and the full IndexedDB
schema. Update it whenever behavior, payloads, or schema change.

## Layout

| File | Responsibility |
|---|---|
| `manifest.json` | MV3 manifest: `sidePanel`, `tabs`; host permissions for `scispace.com` and `api.zotero.org`; content script at `document_start` |
| `service-worker.js` | Enables the panel per tab only for SciSpace URLs; `PANEL_PATH = "sidepanel.html"` |
| `content.js` | The only SciSpace network bridge. Allowlist: `/api/vector-search`, `/api/paper-info/columns/bulk-data`, `/api/paper-info/columns/data`, `/api/paper-info/global-insights` |
| `sidepanel.html` | Panel markup, tab sections (`collect`, `insights`, `columns`, `zotero`, `database`) |
| `sidepanel.js` | All UI logic, crawl queues, SciSpace calls, Zotero client, rendering |
| `sidepanel.css` | Styling |
| `db.js` | IndexedDB schema, migrations, storage helpers; exposes `window.SciSpaceDB` |
| `*.md`, `*.json`, `*.gs.js` at root | Research notes, exported backups, helper scripts — not shipped code |

## Non-negotiable boundaries

- SciSpace requests go `sidepanel.js` → `chrome.runtime.sendMessage` →
  `content.js` `fetch` with `credentials: "include"`. Never `fetch` SciSpace from the
  panel; never add a SciSpace path without updating both `ALLOWED_PATHS` in
  `content.js` and the README's limitation list.
- Zotero requests go directly from the panel to `https://api.zotero.org` with
  `Zotero-API-Key` and `Zotero-API-Version: 3`. No Zotero key ever leaves the browser;
  it lives in the `meta` store and is stripped from backups.
- Keep the extension dependency-free (no npm packages, no CDN imports). It is loaded
  unpacked (`chrome://extensions` → Developer mode → Load unpacked).
- Do not change manifest paths or add files that the manifest references without
  checking every reference site (manifest, HTML `src`/`href`, service worker).

## IndexedDB rules (`db.js`)

- One `DB_NAME` (`SciSpaceResearchCollector`), one `DB_VERSION`, one `STORE_NAMES`
  array. Every store must appear in `STORE_NAMES`; counts, export, import, and
  `clearAll` iterate it, so a forgotten store silently escapes backups.
- Schema changes bump `DB_VERSION`. Create stores additively:
  `if (!db.objectStoreNames.contains("x")) db.createObjectStore(...)`. Guard data
  migrations with `oldVersion > 0 && oldVersion < N`.
- Add an index to an existing store: keep it in the create branch and add an `else`
  branch using `transaction.objectStore(name)` plus
  `if (!store.indexNames.contains(idx)) store.createIndex(idx, path, { unique: false })`.
  Index-only upgrades keep rows; do not recreate the store.
- Migrations run inside the `versionchange` transaction, so key generation there must
  be synchronous (`sha256Hex`, not `crypto.subtle`).
- Deterministic keys are the idempotency mechanism. Reuse the existing helpers:
  `queryKeyFor`, `columnCellId`, `globalInsightBatchId`, `zoteroCollectionId`,
  `zoteroItemId`, `zoteroIndexId`. Do not invent random ids for records that can
  repeat.
- `fold` duplicates, don't multiply them: one run per normalized query, one column cell
  per `[unique_id, key]`, one insight record per `[run_id, ordered paper ids]`, one
  Zotero item per `[library_id, unique_id]`.
- Bump backup `format_version` together with `DB_VERSION`; import must tolerate older
  backups that lack new store arrays.
- After any write, refresh the affected panel section (the `refresh*` functions) so
  caches never drift from IndexedDB.

## SciSpace API rules

- The four endpoints are application endpoints, not a public API. Preserve the exact
  request shapes found in `sidepanel.js`; do not "clean up" payloads.
- Column requests: `key` is always a single string. Array or multi-key payloads are
  rejected with 404, so both `/columns/data` (per paper) and `/bulk-data` (per column)
  send one key.
- Busy responses (429, any 5xx, no response) wait 1 minute and retry the identical
  request; 401/403 or another 4xx stops the batch/queue. Keep this split when adding a
  new loop.
- Global insight: store only `global_insight` text plus citations derived strictly
  from the response's numeric `context_map` keys. Never infer citation numbers from the
  requested paper order; treat empty insight text as a failure and store nothing.
- Every long loop checks `stopRequested`, honors the configured delay (minimum 500 ms),
  and reports progress through the existing status/progress elements.

## Zotero rules

- All calls funnel through `zoteroRequest` (pacing, `Retry-After`/backoff on 429/503,
  abort-on-stop, `ZoteroApiError(status)`).
- Writes are spaced by `zoteroWriteDelay` (`max(user delay, 2500)` ms); Zotero allows
  roughly 30 writes/minute.
- PATCH requires `If-Unmodified-Since-Version` with the item's current version. Fetch
  the item first; never PATCH with a stale or missing version.
- PATCH replaces the whole `relations` object. Merge existing `dc:relation` arrays with
  `zoteroWithRelation`/`zoteroWithRelations` before sending.
- Notes are standalone: `itemType: "note"` and no `parentItem`. Link via
  `dc:relation` URIs (`/users/<id>/items/<key>` or `/groups/<id>/items/<key>`).
- Persist server-generated keys immediately (`note_key`, `note_version`,
  `note_library_id`, item keys) so retries update existing objects instead of creating
  duplicates.
- Zotero notes have no title field; the first line of the note body is the displayed
  title. Same query with different paper blocks must carry a datetime in that first
  line, dedupe by key/marker rather than title.
- Never rescan the whole library inside a bulk write loop; reuse `zoteroItems` and
  `zoteroIndex`.

## Panel conventions

- IIFE + `"use strict"`, 2-space indent, double quotes, semicolons. Match the
  surrounding style; keep comments sparse and factual.
- Use `$`/`$$` helpers, `showToast(message, true)` for errors, and the existing
  `setTaskRunning` (it disables every `.zotero-action` button). New task buttons get
  that class and a handler wired in `init`.
- Guard every task entry with `if (taskRunning) return;` and restore UI state in
  `finally`.
- Escape user/API text with `escapeHtml`; only allowlist `https://scispace.com/...`
  links.

## Verification and testing policy

- There is no test runner or `package.json`. Do not add one, and do not fabricate
  headless/mocked test results.
- The maintainer runs the extension against a logged-in SciSpace session and real
  Zotero credentials. Live integration tests cannot be run from this environment unless
  explicitly requested.
- For code changes, verify syntax with `node --check` on each touched JS file
  (`db.js`, `sidepanel.js`, `content.js`, `service-worker.js`) and report that runtime
  verification was left to the user. Do not claim a feature works end-to-end from a
  syntax check.
- When the user explicitly says not to test, stop at static checks; do not create
  throwaway harnesses or mocks.

## Common change recipes

- **New IndexedDB field/index/store**: bump `DB_VERSION`, extend `STORE_NAMES` if it is
  a store, add create/upgrade code in `onupgradeneeded`, update `README.md` schema table
  and migration notes, then adjust export/import if needed.
- **New SciSpace call**: add the path to `content.js` `ALLOWED_PATHS`, call it through
  `callSciSpaceApi`, reuse the busy/backoff helper, store only documented response
  fields, update README.
- **New Zotero action**: wire a `.zotero-action` button, reuse `zoteroRequest` and the
  progress helpers, persist every returned key, handle 401/403 as fatal, update README.

## Pitfalls

- `zoteroCollections` rows are keyed `[library_id, run_id]`; collections are one per
  search query per library. Do not key them by name.
- `globalInsights` (keyed by `run_id`, block 1–5) is legacy but still imported and
  displayed; `globalInsightBatches` is canonical for all four blocks. Merge, never
  delete either store.
- `res.version` on Zotero writes is the library's `Last-Modified-Version`; item versions
  come from GET/write entries. Read `zoteroItemVersion` rather than guessing.
- Chrome keeps the old file list until the extension is reloaded at
  `chrome://extensions`, and the SciSpace tab needs a reload so the content script
  reinjects.
