# SciSpace Research Collector

A Chrome Manifest V3 extension that opens a side panel only on `https://scispace.com` and its subdomains. It collects vector-search pages and SciSpace's 22 generic paper columns into a local IndexedDB database.

## Features

- Tab-specific Chrome side panel, disabled outside SciSpace.
- Sequential vector search for pages 1–10 (or a smaller selected range).
- Minimum 2,000 ms delay between API requests.
- Normalized `papers` and `authors` records based on the supplied header definitions.
- Original vector-search response saved in `vectorPages` for future reprocessing.
- Search-run metadata and page-to-paper relationships.
- All 22 generic columns, selectable individually or together.
- Bulk column requests, default batch size 20.
- Missing IDs, including IDs listed in `not_found`, retried through the individual `/columns/data` endpoint.
- JSON export and import of every IndexedDB store.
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

### 1. Collect vector-search results

- Enter a query.
- Select the page range. The maximum page is 10.
- Keep the delay at 2,000 ms or increase it.
- Click **Start page crawl**.
- Requests run sequentially. Each completed page is saved before the next page is requested.

The request body uses the supplied vector-search parameters: `page`, `q`, `language`, and `model_variant`.

### 2. Retrieve generic columns

- Open **22 Columns**.
- Check the columns to retrieve.
- Use the same search term as the vector search, or provide a different one.
- Choose a batch size (default 20; maximum 50).
- Click **Fetch selected columns**.

Each bulk request uses `column_type: GENERIC_COLUMN`, `entity_type: PAPER`, and `model_variant: V1`. Any ID absent from a bulk result, including IDs in `not_found`, is retried individually. All requests are sequential and separated by the configured delay.

### 3. Export and restore

- Open **Database**.
- Click **Export database JSON** to save a complete backup.
- To restore, select that JSON file and click **Import selected backup**.
- Import merges records by default. Select **Replace existing local data** to clear the current stores before importing.

The JSON backup contains `papers`, `authors`, `searchRuns`, `searchResults`, `vectorPages`, `columnData`, and `meta`.

## IndexedDB schema

| Store | Primary key | Notes |
|---|---|---|
| `papers` | `unique_id` | Normalized paper fields plus `raw_json` |
| `authors` | `id` | `unique_id:author_index`, with paper reference |
| `searchRuns` | `id` | Query, page range, status, timestamps, paper IDs |
| `searchResults` | `id` | Search run, page, result position, paper ID |
| `vectorPages` | `id` | Full page response, keyed by run and page |
| `columnData` | `id` | `[unique_id, key, search_term]` |
| `meta` | `key` | Small database metadata values |

Column records are keyed by paper, column key, and search term. This allows the same paper and column to retain different answers when queried with different terms.

## Important limitations

- The endpoints in this extension are based on the request examples supplied for this project. They are application endpoints, not a documented public SciSpace API, and SciSpace may change them.
- You must be signed in to SciSpace in the active tab. The extension does not bypass authentication or access controls.
- The extension intentionally limits its network bridge to three SciSpace API paths. It does not read or upload data to a separate server.
- All collected records remain in this browser profile's extension IndexedDB unless you export them.
- A large crawl across all 22 columns can take a while. The delay is enforced between all bulk and individual requests to avoid rapid-fire traffic.
