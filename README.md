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
- Global insight per question: calls SciSpace's `/api/paper-info/global-insights` with the first five papers of a run. Only the returned `global_insight` text and the citation map (footnote number → paper from `context_map`) are stored in the `globalInsights` store; the rest of the response is discarded and citations are never inferred from paper order. `[^N]` footnotes are rendered as links to the cited paper.
- Normalized `papers` and `authors` records based on the supplied header definitions.
- Original vector-search response saved in `vectorPages` for future reprocessing.
- Search-run metadata and page-to-paper relationships; a page snapshot is replaced when it is re-fetched.
- All 22 generic columns, selectable individually or together.
- Per-paper column retrieval by default: one request carries all selected column keys for one paper (`keys: [...]`, `unique_ids: [paperId]`). If SciSpace rejects that payload, the collector falls back to one column per request for the rest of the run.
- Legacy per-column retrieval remains available: one column key for a batch of papers through `/bulk-data`.
- Optional skipping of column cells that are already stored.
- Missing IDs, including IDs listed in `not_found`, retried through the individual `/columns/data` endpoint.
- JSON export and import of every IndexedDB store (import normalizes older backups).
- No external database or API key. The extension uses the SciSpace session already active in the tab.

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
  - **Per paper — columns batched per row** (default): one `/columns/data` request carries every selected column for one paper, e.g. `{"keys":["insights","tldr",…],"unique_ids":["<paper unique_id>"],…}`. This lets SciSpace reuse one paper's context for all of its columns instead of loading many papers for one column.
  - **Per column — bulk across papers**: the previous behaviour, using `/bulk-data` with one column key and a batch of paper IDs.
- Leave **Skip cells already saved** checked to avoid re-fetching stored values.

If SciSpace rejects the multi-column payload, the collector tries the equivalent `key: [...]` spelling on the same paper, and if that is rejected too it finishes the run with single-column requests. Either way the status line reports which fallback was used. Column results are keyed by paper and column only; the search term is stored as request context (`request_search_term`). Any ID absent from a bulk result, including IDs in `not_found`, is retried individually. All requests are sequential and separated by the configured delay.

### 3. Backfill the core columns queue

The **Core columns queue** (at the bottom of the **22 Columns** tab) keeps the first four generic columns complete for every saved search run: Insights (`insights`), TL;DR (`tldr`), Conclusions (`conclusions`) and Results (`results`).

- Click **Scan runs & queue missing**. For each `searchRuns` record, its query is looked up in the `request_search_term` index on `columnData`. A run is queued when any of its papers has no stored cell for one or more of the four core keys; the list shows each queued run with its missing cell count.
- Click **Run queue**. Missing cells are requested in batches of up to four keys per paper, with single-column fallback if the multi-column payload is rejected.
- On a busy response (HTTP 429, any 5xx, timeout, or no response) the queue shows a waiting message, waits 1 minute, and retries the same request. Press **Stop** to cancel during the wait.
- On 401, 403 or any other 4xx response the queue terminates immediately: the interrupted run returns to pending, the status line names the HTTP code, and remaining entries stay queued so the queue can be resumed after the SciSpace session is fixed.
- Completed cells are saved to `columnData` with the run's query as `request_search_term`, so a re-scan only queues what is still missing.

### 4. Fetch global insight

The **Global Insight** tab requests SciSpace's global insight for a search run (its first five papers, in stored result order).

- Pick a run; its query appears in the read-only field and becomes `search_term`.
- Click **Fetch global insight** for that run, or **Fetch all missing runs** to fetch every run that has no stored insight yet.
- The request body matches SciSpace's app: `search_term`, `entity_full_slugs` (from the stored `papers` records), `language`, `entity_type: "PAPER"`, `model_variant: "V1"`, `settings: { citation_style: "apa", answer_format: "bulleted" }`.
- Only two things are saved per run, keyed by `run_id`: the `global_insight` text verbatim, and `citations` — for each numeric footnote key present in SciSpace's `context_map`, the paper's `unique_id` and `full_slug` as returned. Empty entries and non-numeric keys are dropped; no citation is ever assigned from the requested paper list. Runs, query, requested paper IDs and slugs are kept only as provenance.
- The stored insight is rendered with line breaks preserved. Each `[^N]` marker links to `https://scispace.com/papers/<full_slug>` only when the stored citation has a safe slug; otherwise it stays plain text.
- Busy responses (429, 5xx, no response) wait 1 minute and retry the identical request; 401, 403 or another 4xx stops a batch and the failed run is not stored.

### 5. Export and restore

- Open **Database**.
- Click **Export database JSON** to save a complete backup.
- To restore, select that JSON file and click **Import selected backup**.
- Import merges records by default. Select **Replace existing local data** to clear the current stores before importing.

The JSON backup contains `papers`, `authors`, `searchRuns`, `searchResults`, `vectorPages`, `columnData`, `globalInsights`, and `meta` (backup `format_version` 4). Older backups are normalized during import: duplicate query runs are consolidated and column rows are reduced to one per paper-column pair.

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
| `meta` | `key` | Small database metadata values |

Schema version 4. Opening version 1–3 databases upgrades in place and adds the `globalInsights` store (`globalInsights` is a new store in version 4):

- Old `searchRuns` rows for the same query are consolidated into one record, and their page snapshots and result rows are remapped to the deterministic run key.
- Column rows are collapsed to one record per `[unique_id, key]`, keeping the most recently fetched value.

Keep the same unpacked extension folder when updating, so Chrome keeps the same extension identity and IndexedDB.

## Important limitations

- The endpoints in this extension are based on the request examples supplied for this project. They are application endpoints, not a documented public SciSpace API, and SciSpace may change them.
- You must be signed in to SciSpace in the active tab. The extension does not bypass authentication or access controls.
- The extension intentionally limits its network bridge to four SciSpace API paths (`/api/vector-search`, `/api/paper-info/columns/bulk-data`, `/api/paper-info/columns/data`, `/api/paper-info/global-insights`). It does not read or upload data to a separate server.
- All collected records remain in this browser profile's extension IndexedDB unless you export them.
- A large crawl across all 22 columns can take a while. The delay is enforced between all bulk and individual requests to avoid rapid-fire traffic.
