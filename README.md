# SciSpace Research Collector

A Chrome Manifest V3 extension that opens a side panel only on `https://scispace.com` and its subdomains. It collects vector-search pages and SciSpace's 22 generic paper columns into a local IndexedDB database.

## Features

- Tab-specific Chrome side panel, disabled outside SciSpace.
- Sequential vector search for pages 1–10. The SciSpace login API only serves pages 1–10, so every question is crawled across that full range automatically.
- Multi-line query queue: each non-empty line in the query box is one question; duplicates (after normalization) are ignored, and questions are crawled one after another.
- Minimum 500 ms delay between API requests.
- One `searchRuns` record per exact query (text, language and model variant). Running or re-running the same query refreshes that record instead of creating a duplicate.
- Re-run from the Database tab; the previous and new paper lists are compared and the delta (`added` / `removed`) is stored on the run.
- Core columns queue: scans every saved search run against the `request_search_term` index on `columnData` and queues runs that still lack any of the first four columns (Insights, TL;DR, Conclusions, Results) for any of their papers. Busy responses (429, 5xx, no response) wait 1 minute and retry; 401, 403 or another 4xx response terminates the queue with the remaining entries still queued.
- Global insight per question: calls SciSpace's `/api/paper-info/global-insights` for five papers at a time — the four blocks from the first 20 papers of a run (1–5, 6–10, 11–15, 16–20). Only the returned `global_insight` text and the citation map (footnote number → paper from `context_map`) are stored; papers 1–5 also stay in `globalInsights` for compatibility and every block is stored in `globalInsightBatches`. The stored list follows the selected run. `[^N]` footnotes are rendered as links to the cited paper.
- Normalized `papers` and `authors` records based on the supplied header definitions.
- Zotero group library integration: paste a Zotero API key (stored in IndexedDB `meta`, excluded from backups), discover groups you can write to, list the query + DOI list for each search run, find/create one collection per query, check which DOIs already exist in the library, and store each DOI's Zotero item key in `zoteroItems` for later updates.
- One-click save into Zotero: every paper of the selected run(s) is written to the group, one collection per search query, with item keys cached so the same paper is reused across collections instead of being duplicated. A second pass adds the cached items to any missing collection without re-creating them.
- Global insight → Zotero note: pick five papers (the picker lists the run's first 20), call SciSpace global insight, then create one standalone Zotero note and link it bidirectionally to those papers with `dc:relation`. The note key is stored, so re-running the same five papers updates that note instead of creating another.
- Original vector-search response saved in `vectorPages` for future reprocessing.
- Search-run metadata and page-to-paper relationships; a page snapshot is replaced when it is re-fetched.
- All 22 generic columns, selectable individually or together.
- Per-paper column retrieval by default: the collector walks paper by paper and sends one `/columns/data` request per column with `key` as a single string (`{"key":"insights","unique_ids":[paperId],…}`). SciSpace rejects array-valued or multi-key payloads with 404, so the extension never sends one.
- Legacy per-column retrieval remains available: one column key for a batch of papers through `/bulk-data`.
- Optional skipping of column cells that are already stored.
- Missing IDs, including IDs listed in `not_found`, retried through the individual `/columns/data` endpoint.
- JSON export and import of every IndexedDB store (import normalizes older backups).
- No external database. The extension uses the SciSpace session already active in the tab; Zotero (optional) uses an API key you paste in the Zotero tab.

## Install in Chrome or Chromium

1. Extract `scispace-research-collector.zip` to a folder.
2. Open `chrome://extensions`.
3. Enable **Developer mode**.
4. Choose **Load unpacked** and select the extracted `scispace-research-collector` folder.
5. Open `https://scispace.com` and sign in.
6. Reload the SciSpace tab once after installing or updating the extension. This ensures its content script is loaded.
7. Click the extension icon to open the side panel.

The extension requires Chrome 116 or newer for the tab-specific side panel workflow.

## Workflow

### 1. Collect or re-run queries

- Enter one question per line in the query box.
- Keep the delay at 500 ms or increase it.
- Click **Start page crawl**. Blank lines are skipped and duplicate lines are collapsed, then each question is queued in order.
- Requests run sequentially. Every question is crawled across pages 1–10 (the login API limit); each completed page is saved before the next page is requested.

The request body uses the supplied vector-search parameters: `page`, `q`, `language`, and `model_variant`.

The run is keyed by the query text (normalized), language and model variant. Starting the same query again is a re-run: the existing run is refreshed, `run_count` is incremented, and each re-fetched page replaces its previous snapshot. Vector search can return a slightly different list, so after a re-run the status line reports how many papers were added or dropped. Pages outside 1–10 are removed from the run.

To re-run a different stored query, open **Database**, then click **Re-run search** on its run card. The form is filled with that run's query and language, and the refresh starts immediately.

### 2. Retrieve generic columns

- Open **22 Columns**.
- Choose the search run whose papers should be queried. Its query fills the read-only **Search term (from the selected run)** field, which becomes the request's `search_term`.
- Check the columns to retrieve.
- Choose a request strategy:
  - **Per paper — one column per request** (default): the collector walks paper by paper and sends one `/columns/data` request per column, e.g. `{"key":"insights","unique_ids":["<paper unique_id>"],…}`. Ordering requests by paper lets SciSpace reuse one paper's context across its columns.
  - **Per column — bulk across papers**: the previous behaviour, using `/bulk-data` with one column key and a batch of paper IDs.
- Leave **Skip cells already saved** checked to avoid re-fetching stored values.

`key` is always a single column-name string on every request; array or multi-key payloads are never sent because SciSpace answers them with 404 `{"message":"Something went wrong"}`. Column results are keyed by paper and column only; the search term is stored as request context (`request_search_term`). Any ID absent from a bulk result, including IDs in `not_found`, is retried individually. All requests are sequential and separated by the configured delay.

### 3. Backfill the core columns queue

The **Core columns queue** (at the bottom of the **22 Columns** tab) keeps the first four generic columns complete for every saved search run: Insights (`insights`), TL;DR (`tldr`), Conclusions (`conclusions`) and Results (`results`).

- Click **Scan runs & queue missing**. For each `searchRuns` record, its query is looked up in the `request_search_term` index on `columnData`. A run is queued when any of its papers has no stored cell for one or more of the four core keys; the list shows each queued run with its missing cell count.
- Click **Run queue**. Missing cells are requested one column per request (`key` is a single string), paper by paper.
- On a busy response (HTTP 429, any 5xx, timeout, or no response) the queue shows a waiting message, waits 1 minute, and retries the same request. Press **Stop** to cancel during the wait.
- On 401, 403 or any other 4xx response the queue terminates immediately: the interrupted run returns to pending, the status line names the HTTP code, and remaining entries stay queued so the queue can be resumed after the SciSpace session is fixed.
- Completed cells are saved to `columnData` with the run's query as `request_search_term`, so a re-scan only queues what is still missing.

### 4. Fetch global insight

The **Global Insight** tab requests SciSpace's global insight for a search run, five papers at a time.

- Pick a run; its query appears in the read-only field and becomes `search_term`.
- Pick a paper block: **Papers 1–5**, **6–10**, **11–15** or **16–20** (blocks beyond the run's paper count are disabled).
- Click **Fetch selected block** for that block, **Fetch all four blocks** to fetch the whole first 20 of the selected run at once, or **Fetch all missing (all queries)** to queue every missing block (1–5, 6–10, 11–15, 16–20, whichever exist) for every saved run; blocks with a stored record are skipped.
- Each block is stored in `globalInsightBatches` (and block 1–5 also in `globalInsights`). **Stored global insights** follows the run selected in **Search run** — no separate filter — showing that query's blocks as cards ordered `Papers 1–5` → `Papers 16–20`; each card shows whether that block is synced to a Zotero note, in which group, the note key and, when linked, the paper keys.
- The request body matches SciSpace's app: `search_term`, `entity_full_slugs` (from the stored `papers` records), `language`, `entity_type: "PAPER"`, `model_variant: "V1"`, `settings: { citation_style: "apa", answer_format: "bulleted" }`.
- Each block's insight text and citations are stored verbatim; the rest of the response is discarded. For papers 1–5 the original `globalInsights` record is kept keyed by `run_id`; every block is also stored in `globalInsightBatches` keyed by run + ordered paper IDs. No citation is ever assigned from the requested paper list.
- The stored insight is rendered with line breaks preserved. Each `[^N]` marker links to `https://scispace.com/papers/<full_slug>` only when the stored citation has a safe slug; otherwise it stays plain text.
- Busy responses (429, 5xx, no response) wait 1 minute and retry the identical request; 401, 403 or another 4xx stops a batch and the failed run is not stored.

### 5. Match papers in a Zotero library

The **Zotero** tab links search runs to a Zotero library — either your personal user library (when the key grants user write access) or a writable group library.

- Paste a Zotero API key with library write access and click **Save key**. The key is stored in the IndexedDB `meta` store (`zotero_api_key`), shown only as its last four characters, and is never included in database backups.
- Click **Find writable groups**. The extension calls `GET /keys/current`, lists groups through `GET /users/{userID}/groups`, checks each group's `libraryEditing` rule against your role, and stores writable libraries in `zoteroLibraries` (group id, name, role, library editing, item count). If the key has `access.user.write`, the personal library is stored too with `library_type: "user"` and its `user_id`; all later calls use `/users/{userID}/...` instead of `/groups/{groupID}/...`. Every library row keeps its own `version` and `version_fetched_at` timestamp.
- Choose a destination library and a search run (or check **Loop every saved search run**). The read-only textarea lists the run's query followed by every unique DOI found in `papers.doi` for its `uniqueIds`. **Copy DOIs only** copies just the DOI lines so they can be imported into Zotero manually.
- Import those DOIs into a collection inside the selected library, then click **Create / find collections** to store one collection per query (name = the query text) in `zoteroCollections` with its Zotero collection key.
- Click **Check DOIs in library** to sync the group's top-level items (100 per request; only items changed since the stored library version after the first sync) and report how many DOIs exist, are missing, or are already in the run's collection.
- Click **Fetch Zotero item keys**. The extension keeps a local mirror of the group's top-level items in `zoteroIndex` and only downloads what changed since the stored library version (`zoteroLibraries.version`): it sends `GET /groups/<groupID>/items/top?since=<version>&includeTrashed=1` with `If-Modified-Since-Version: <version>`, so Zotero can answer `304 Not Modified` when nothing changed. Changed items are merged into the index (trashed items are removed); the whole library is downloaded only on the first sync or when no cached index exists yet. Each match is saved in `zoteroItems` as `[library_id, unique_id]` with `doi`, the Zotero item `key`, `version`, title and collection membership.
- Click **Save papers into Zotero** to do the whole write in one pass. The extension ensures one collection per search run (the collection name is exactly the query), reuses every item key already cached in `zoteroItems`, adds those existing items to the run's collection with `POST /collections/{key}/items`, and creates only the missing papers in batches of up to 50. Papers are deduplicated by DOI (or `unique_id` when there is no DOI), across all selected runs. A paper that already belongs to a collection is counted as *already present* and is never created twice. Writes are paced at 2.5 s or the configured delay (whichever is longer) to stay inside Zotero's 30 writes/minute limit.
- Collection membership is refreshed on every successful write, so a later query can reuse the same item key and put the paper into a different collection without duplicating it.

All Zotero requests use `Zotero-API-Key` with `Zotero-API-Version: 3`, are spaced by the configured delay, honour `Retry-After` on 429/503 (60 s default), and can be stopped with **Stop**. POST requests carry a 32-character `Zotero-Write-Token` (hyphen-free UUID); adding existing items to a collection sends the space-delimited item keys as `Content-Type: text/plain`, as Zotero requires. Failed writes are reported as `Save incomplete` with the first Zotero error instead of claiming success.

### 6. Save a global insight as a Zotero note

The **Global insight → Zotero note** block writes a SciSpace global insight into a note that stays linked to the papers it summarises.

- Choose a run, then pick exactly **five** papers from its first 20. The first five are pre-checked; the `1–5`, `6–10`, `11–15` and `16–20` buttons select a block, and the counter shows `N / 5 selected`. Each paper row shows its Zotero item key and the group where it is already synced, if any.
- Click **Global insight → Zotero note**. The extension sends one SciSpace global insight request using the five picked paper slugs, then stores the result in `globalInsightBatches` keyed by run + ordered paper IDs.
- Under **Stored insight notes**, filter by query to see that query's four blocks; each row shows the group, note key and linked item keys.
- With **Link note to Zotero papers** checked, it creates a standalone Zotero note (no `parentItem`), then patches each paper's `relations["dc:relation"]` to include the note URI and mirrors the paper URIs on the note. Existing relations are merged, never overwritten, and `If-Unmodified-Since-Version` is sent on every PATCH. If a paper's key is not cached yet, the incremental library sync looks it up by DOI, then by normalised title + year.
- The note key and version are stored on the batch, so running the same five papers again updates that note in place. If the note belongs to a different group library, a new note is created for the newly selected group.
- Only papers with a known Zotero item key can be linked; the status line reports how many of the five were actually linked.

### 7. Export and restore

- Open **Database**.
- Click **Export database JSON** to save a complete backup.
- To restore, select that JSON file and click **Import selected backup**.
- Import merges records by default. Select **Replace existing local data** to clear the current stores before importing.

The JSON backup contains `papers`, `authors`, `searchRuns`, `searchResults`, `vectorPages`, `columnData`, `globalInsights`, `zoteroLibraries`, `zoteroCollections`, `zoteroItems`, `zoteroIndex`, `globalInsightBatches`, and `meta` (backup `format_version` 6). The `zotero_api_key` meta row is always excluded from exports and ignored on import. Older backups are normalized during import: duplicate query runs are consolidated and column rows are reduced to one per paper-column pair.

## IndexedDB schema

| Store | Primary key | Notes |
|---|---|---|
| `papers` | `unique_id` | Normalized paper fields plus `raw_json`; numeric SciSpace `id`, `full_slug`, and `scispace_url` (`https://scispace.com/papers/<full_slug>`) are kept |
| `authors` | `id` | `unique_id:author_index`, with paper reference |
| `searchRuns` | `id` | Deterministic query key (`q_…`); query, page range, status, timestamps, `run_count`, paper IDs, `last_delta` |
| `searchResults` | `id` | Search run, page, result position, paper ID |
| `vectorPages` | `id` | Full page response, keyed by run and page |
| `columnData` | `id` | `[unique_id, key]`; numeric paper ID stored in `paper_id`, request term in `request_search_term` |
| `globalInsights` | `run_id` | Only `global_insight`, `citations` (footnote number → `{ unique_id, full_slug }` from SciSpace's `context_map`), plus `query`, `language`, `model_variant`, requested `paper_unique_ids` / `entity_full_slugs` and `fetched_at` |
| `zoteroLibraries` | `id` | Writable Zotero libraries (`group` or `user`): `library_type`, `group_id` / `user_id`, `name`, `role`, `library_editing`, `num_items`, plus incremental sync state `version` (`Last-Modified-Version`) and `version_fetched_at` |
| `zoteroCollections` | `id` | `[library_id, run_id]`; query, collection name, `collection_key`, `version`, `created` |
| `zoteroItems` | `id` | `[library_id, unique_id]`; `doi`, Zotero item `key`, `version`, title, collections membership; `unique_id` references `papers` |
| `zoteroIndex` | `id` | `[library_id, item_key]`; local mirror of top-level Zotero items: `version`, `title`, `title_key`, `doi`, `item_type`, `collections`; used to resolve DOIs offline and merge incremental `since` changes |
| `globalInsightBatches` | `id` | `[run_id, [paper_unique_ids]]`; the picked five papers, `entity_full_slugs`, `global_insight`, `citations`, plus Zotero note provenance: `note_key`, `note_version`, `note_library_id`, `linked_item_keys`, `note_error` |
| `meta` | `key` | Small database metadata values, including `zotero_api_key` (never exported) |

Schema version 8. Opening older databases upgrades in place: version 4 adds `globalInsights`, version 5 adds `zoteroLibraries`, `zoteroCollections` and `zoteroItems`, version 7 adds `globalInsightBatches` (version 6 was bumped again so any database that already opened an intermediate v6 schema creates the store), and version 8 adds `zoteroIndex`. Meta rows from older backups are preserved.

- Old `searchRuns` rows for the same query are consolidated into one record, and their page snapshots and result rows are remapped to the deterministic run key.
- Column rows are collapsed to one record per `[unique_id, key]`, keeping the most recently fetched value.

Keep the same unpacked extension folder when updating, so Chrome keeps the same extension identity and IndexedDB.

## Important limitations

- The endpoints in this extension are based on the request examples supplied for this project. They are application endpoints, not a documented public SciSpace API, and SciSpace may change them.
- You must be signed in to SciSpace in the active tab. The extension does not bypass authentication or access controls.
- The extension intentionally limits its SciSpace network bridge to four SciSpace API paths (`/api/vector-search`, `/api/paper-info/columns/bulk-data`, `/api/paper-info/columns/data`, `/api/paper-info/global-insights`). It does not read or upload data to a separate server. The Zotero tab calls `https://api.zotero.org/*` directly from the side panel with the key you provide.
- All collected records remain in this browser profile's extension IndexedDB unless you export them.
- A large crawl across all 22 columns can take a while. The delay is enforced between all bulk and individual requests to avoid rapid-fire traffic.
