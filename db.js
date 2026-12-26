(() => {
  "use strict";

  const DB_NAME = "SciSpaceResearchCollector";
  const DB_VERSION = 9;
  const QUERY_KEY_PREFIX = "q_";
  const STORE_NAMES = [
    "papers",
    "authors",
    "searchRuns",
    "searchResults",
    "vectorPages",
    "columnData",
    "globalInsights",
    "zoteroLibraries",
    "zoteroCollections",
    "zoteroItems",
    "zoteroIndex",
    "globalInsightBatches",
    "meta"
  ];

  let dbPromise;

  function requestToPromise(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB request failed."));
    });
  }

  function transactionToPromise(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error("IndexedDB transaction failed."));
      transaction.onabort = () => reject(transaction.error || new Error("IndexedDB transaction aborted."));
    });
  }

  // ---------------------------------------------------------------------------
  // Deterministic keys
  // ---------------------------------------------------------------------------

  function rotr(value, bits) {
    return (value >>> bits) | (value << (32 - bits));
  }

  // Synchronous SHA-256 (UTF-8 text -> lowercase hex). IndexedDB schema
  // upgrades run inside a versionchange transaction, where async crypto.subtle
  // is not safe to await, so the query key must be computable synchronously.
  function sha256Hex(text) {
    const K = new Uint32Array([
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ]);
    const bytes = new TextEncoder().encode(String(text));
    const paddedLength = (((bytes.length + 9) + 63) >> 6) << 6;
    const padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    const bitLength = bytes.length * 8;
    view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
    view.setUint32(paddedLength - 4, bitLength >>> 0, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let offset = 0; offset < paddedLength; offset += 64) {
      for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
      for (let i = 16; i < 64; i += 1) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }

      let a = h0;
      let b = h1;
      let c = h2;
      let d = h3;
      let e = h4;
      let f = h5;
      let g = h6;
      let h = h7;

      for (let i = 0; i < 64; i += 1) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) | 0;
        h = g;
        g = f;
        f = e;
        e = (d + t1) | 0;
        d = c;
        c = b;
        b = a;
        a = (t1 + t2) | 0;
      }

      h0 = (h0 + a) | 0;
      h1 = (h1 + b) | 0;
      h2 = (h2 + c) | 0;
      h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0;
      h5 = (h5 + f) | 0;
      h6 = (h6 + g) | 0;
      h7 = (h7 + h) | 0;
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
      .map(value => (value >>> 0).toString(16).padStart(8, "0"))
      .join("");
  }

  function normalizeQueryText(value) {
    return String(value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  }

  // One run per exact query: same text, language and model variant always map
  // to the same primary key, so re-running refreshes that record in place.
  function queryKeyFor(query, language = "en", modelVariant = "V1") {
    const material = [
      normalizeQueryText(query),
      String(language || "en").trim().toLowerCase(),
      String(modelVariant || "V1").trim().toUpperCase()
    ].join("\u0000");
    return `${QUERY_KEY_PREFIX}${sha256Hex(material).slice(0, 24)}`;
  }

  function columnCellId(uniqueId, key) {
    return JSON.stringify([uniqueId, key]);
  }

  function isColumnEntry(value) {
    return Boolean(value) &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.prototype.hasOwnProperty.call(value, "data") &&
      value.data !== null &&
      value.data !== undefined;
  }

  // Parses single-column (one key per request) and multi-column responses.
  // Multi-column replies may nest the columns under columns/column_data/results
  // or list them directly, keyed by column key; single-column replies return
  // the { data, context_map } entry itself.
  function extractColumnCells(response, uniqueId, keys) {
    const wanted = (Array.isArray(keys) ? keys : []).filter(Boolean);
    const cells = new Map();
    if (!wanted.length) return cells;

    const root = response?.data && typeof response.data === "object" && !Array.isArray(response.data)
      ? response.data
      : (response && typeof response === "object" && !Array.isArray(response) ? response : null);
    if (!root) return cells;

    const nested = uniqueId && root[uniqueId] && typeof root[uniqueId] === "object" && !Array.isArray(root[uniqueId])
      ? root[uniqueId]
      : null;
    const container = nested || root;

    const layers = [
      container,
      container?.columns,
      container?.column_data,
      container?.results,
      container?.data && typeof container.data === "object" ? container.data : null
    ];

    for (const layer of layers) {
      if (!layer || typeof layer !== "object" || Array.isArray(layer)) continue;
      for (const key of wanted) {
        if (cells.has(key)) continue;
        const value = layer[key];
        if (isColumnEntry(value)) cells.set(key, value);
      }
    }

    if (!cells.size && wanted.length === 1 && isColumnEntry(container)) {
      cells.set(wanted[0], container);
    }
    return cells;
  }

  // ---------------------------------------------------------------------------
  // Record normalisation / consolidation (shared by migration and import)
  // ---------------------------------------------------------------------------

  function normalizeRunRecord(run) {
    const queryKey = typeof run?.query_key === "string" && run.query_key.startsWith(QUERY_KEY_PREFIX)
      ? run.query_key
      : queryKeyFor(run?.query, run?.language, run?.model_variant);
    return {
      ...run,
      id: queryKey,
      query_key: queryKey,
      first_started_at: run?.first_started_at || run?.started_at || null,
      run_count: Number(run?.run_count) > 0 ? Number(run.run_count) : 1
    };
  }

  function runPriority(run) {
    return [
      Number(run?.pages_completed) || 0,
      String(run?.started_at || ""),
      JSON.stringify(run?.errors || []).length // prefer the emptier error list on ties
    ];
  }

  function compareRunsByPriority(a, b) {
    const left = runPriority(a);
    const right = runPriority(b);
    if (left[0] !== right[0]) return right[0] - left[0];
    if (left[1] !== right[1]) return right[1].localeCompare(left[1]);
    return left[2] - right[2];
  }

  function consolidateRuns(runRows, resultRows, pageRows) {
    const runs = Array.isArray(runRows) ? runRows.filter(Boolean) : [];
    const results = Array.isArray(resultRows) ? resultRows.filter(Boolean) : [];
    const pages = Array.isArray(pageRows) ? pageRows.filter(Boolean) : [];

    const groups = new Map();
    const idByOldId = new Map();
    for (const raw of runs) {
      const normalized = normalizeRunRecord(raw);
      const oldId = raw.id;
      if (oldId !== undefined) idByOldId.set(oldId, normalized.id);
      const entry = { ...normalized, __oldId: oldId };
      if (!groups.has(normalized.id)) groups.set(normalized.id, []);
      groups.get(normalized.id).push(entry);
    }

    const outRuns = [];
    const outResults = [];
    const outPages = [];

    for (const [id, entries] of groups) {
      const ordered = [...entries].sort(compareRunsByPriority);
      const canonical = ordered[0];

      // One page snapshot survives per page: the canonical run wins, then the
      // next most complete run, and so on.
      const pageWinner = new Map();
      for (const entry of ordered) {
        for (const page of pages) {
          if (page.run_id !== entry.__oldId) continue;
          if (!pageWinner.has(page.page)) pageWinner.set(page.page, entry.__oldId);
        }
        for (const row of results) {
          if (row.run_id !== entry.__oldId) continue;
          if (!pageWinner.has(row.page)) pageWinner.set(row.page, entry.__oldId);
        }
      }

      const startedTimes = entries.map(entry => entry.started_at).filter(Boolean).sort();
      const completedTimes = entries.map(entry => entry.completed_at).filter(Boolean).sort();
      const merged = {
        ...canonical,
        id,
        query_key: id,
        first_started_at: entries.map(entry => entry.first_started_at || entry.started_at).filter(Boolean).sort()[0] || null,
        started_at: startedTimes[startedTimes.length - 1] || canonical.started_at || null,
        completed_at: completedTimes[completedTimes.length - 1] || null,
        run_count: entries.reduce((sum, entry) => sum + (Number(entry.run_count) || 1), 0)
      };
      delete merged.__oldId;
      outRuns.push(merged);

      for (const page of pages) {
        if (pageWinner.get(page.page) !== page.run_id) continue;
        outPages.push({ ...page, id: `${id}:${page.page}`, run_id: id });
      }

      for (const row of results) {
        if (pageWinner.get(row.page) !== row.run_id) continue;
        if (!entries.some(entry => entry.__oldId === row.run_id)) continue;
        outResults.push({ ...row, id: `${id}:${row.page}:${row.result_index}`, run_id: id });
      }
    }

    return { runs: outRuns, results: outResults, pages: outPages, idByOldId };
  }

  function normalizeColumnRecord(row, paperIdByUniqueId = new Map()) {
    if (!row?.unique_id || !row?.key) return null;
    const normalized = {
      ...row,
      id: columnCellId(row.unique_id, row.key),
      paper_id: row.paper_id ?? paperIdByUniqueId.get(row.unique_id) ?? null,
      request_search_term: row.request_search_term ?? row.search_term ?? null
    };
    delete normalized.search_term;
    return normalized;
  }

  function columnRecordIsNewer(candidate, existing) {
    const candidateTime = Date.parse(candidate?.fetched_at || "") || 0;
    const existingTime = Date.parse(existing?.fetched_at || "") || 0;
    return candidateTime >= existingTime;
  }

  // ---------------------------------------------------------------------------
  // Schema
  // ---------------------------------------------------------------------------

  function createColumnIndexes(store) {
    if (!store.indexNames.contains("paper_id")) store.createIndex("paper_id", "paper_id", { unique: false });
    if (!store.indexNames.contains("unique_id")) store.createIndex("unique_id", "unique_id", { unique: false });
    if (!store.indexNames.contains("key")) store.createIndex("key", "key", { unique: false });
    if (!store.indexNames.contains("request_search_term")) store.createIndex("request_search_term", "request_search_term", { unique: false });
  }

  function migrateColumnsToPaperColumnIdentity(transaction) {
    const columnStore = transaction.objectStore("columnData");
    const papersStore = transaction.objectStore("papers");
    const oldRowsRequest = columnStore.getAll();
    const papersRequest = papersStore.getAll();
    let oldRows = null;
    let paperRows = null;

    const migrate = () => {
      if (!oldRows || !paperRows) return;
      const paperIdByUniqueId = new Map(
        paperRows.filter(paper => paper?.unique_id).map(paper => [paper.unique_id, paper.id ?? null])
      );
      const latestByPaperColumn = new Map();
      for (const oldRow of oldRows) {
        const normalized = normalizeColumnRecord(oldRow, paperIdByUniqueId);
        if (!normalized) continue;
        const previous = latestByPaperColumn.get(normalized.id);
        if (!previous || columnRecordIsNewer(normalized, previous)) {
          latestByPaperColumn.set(normalized.id, normalized);
        }
      }
      columnStore.clear();
      for (const row of latestByPaperColumn.values()) columnStore.put(row);
    };

    oldRowsRequest.onsuccess = () => {
      oldRows = oldRowsRequest.result || [];
      migrate();
    };
    papersRequest.onsuccess = () => {
      paperRows = papersRequest.result || [];
      migrate();
    };
  }

  function migrateRunsToQueryKeys(transaction) {
    const runsStore = transaction.objectStore("searchRuns");
    const resultsStore = transaction.objectStore("searchResults");
    const pagesStore = transaction.objectStore("vectorPages");
    const metaStore = transaction.objectStore("meta");

    const requests = [
      runsStore.getAll(),
      resultsStore.getAll(),
      pagesStore.getAll(),
      metaStore.getAll()
    ];
    let runs = null;
    let results = null;
    let pages = null;
    let metaRows = null;

    const migrate = () => {
      if (!runs || !results || !pages || !metaRows) return;
      const consolidated = consolidateRuns(runs, results, pages);

      runsStore.clear();
      resultsStore.clear();
      pagesStore.clear();
      consolidated.runs.forEach(run => runsStore.put(run));
      consolidated.results.forEach(row => resultsStore.put(row));
      consolidated.pages.forEach(page => pagesStore.put(page));

      for (const row of metaRows) {
        if (row?.key === "latest_run_id" && consolidated.idByOldId.has(row.value)) {
          metaStore.put({ ...row, value: consolidated.idByOldId.get(row.value) });
        }
      }
    };

    requests[0].onsuccess = () => { runs = requests[0].result || []; migrate(); };
    requests[1].onsuccess = () => { results = requests[1].result || []; migrate(); };
    requests[2].onsuccess = () => { pages = requests[2].result || []; migrate(); };
    requests[3].onsuccess = () => { metaRows = requests[3].result || []; migrate(); };
  }

  function openDB() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = event => {
        const db = event.target.result;
        const transaction = event.target.transaction;
        const oldVersion = event.oldVersion;

        if (!db.objectStoreNames.contains("papers")) {
          const store = db.createObjectStore("papers", { keyPath: "unique_id" });
          store.createIndex("doi", "doi", { unique: false });
          store.createIndex("title", "title", { unique: false });
          store.createIndex("updated_at", "updated_at", { unique: false });
        }

        if (!db.objectStoreNames.contains("authors")) {
          const store = db.createObjectStore("authors", { keyPath: "id" });
          store.createIndex("paper_unique_id", "paper_unique_id", { unique: false });
          store.createIndex("author_unique_id", "author_unique_id", { unique: false });
        }

        if (!db.objectStoreNames.contains("searchRuns")) {
          const store = db.createObjectStore("searchRuns", { keyPath: "id" });
          store.createIndex("started_at", "started_at", { unique: false });
        }

        if (!db.objectStoreNames.contains("searchResults")) {
          const store = db.createObjectStore("searchResults", { keyPath: "id" });
          store.createIndex("run_id", "run_id", { unique: false });
          store.createIndex("unique_id", "unique_id", { unique: false });
        }

        if (!db.objectStoreNames.contains("vectorPages")) {
          const store = db.createObjectStore("vectorPages", { keyPath: "id" });
          store.createIndex("run_id", "run_id", { unique: false });
          store.createIndex("page", "page", { unique: false });
        }

        if (!db.objectStoreNames.contains("columnData")) {
          const store = db.createObjectStore("columnData", { keyPath: "id" });
          createColumnIndexes(store);
        } else if (oldVersion > 0) {
          if (oldVersion < 2) migrateColumnsToPaperColumnIdentity(transaction);
          const columnStore = transaction.objectStore("columnData");
          if (columnStore.indexNames.contains("search_term")) columnStore.deleteIndex("search_term");
          createColumnIndexes(columnStore);
        }

        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }

        if (!db.objectStoreNames.contains("globalInsights")) {
          const store = db.createObjectStore("globalInsights", { keyPath: "run_id" });
          store.createIndex("fetched_at", "fetched_at", { unique: false });
        }

        if (!db.objectStoreNames.contains("zoteroLibraries")) {
          const store = db.createObjectStore("zoteroLibraries", { keyPath: "id" });
          store.createIndex("name", "name", { unique: false });
        }

        if (!db.objectStoreNames.contains("zoteroCollections")) {
          const store = db.createObjectStore("zoteroCollections", { keyPath: "id" });
          store.createIndex("run_id", "run_id", { unique: false });
          store.createIndex("library_id", "library_id", { unique: false });
          store.createIndex("collection_key", "collection_key", { unique: false });
          store.createIndex("fetched_at", "fetched_at", { unique: false });
        } else {
          const store = transaction.objectStore("zoteroCollections");
          if (!store.indexNames.contains("fetched_at")) {
            store.createIndex("fetched_at", "fetched_at", { unique: false });
          }
        }

        if (!db.objectStoreNames.contains("zoteroItems")) {
          const store = db.createObjectStore("zoteroItems", { keyPath: "id" });
          store.createIndex("unique_id", "unique_id", { unique: false });
          store.createIndex("doi", "doi", { unique: false });
          store.createIndex("library_id", "library_id", { unique: false });
          store.createIndex("key", "key", { unique: false });
        }

        if (!db.objectStoreNames.contains("zoteroIndex")) {
          const store = db.createObjectStore("zoteroIndex", { keyPath: "id" });
          store.createIndex("library_id", "library_id", { unique: false });
        }

        if (!db.objectStoreNames.contains("globalInsightBatches")) {
          const store = db.createObjectStore("globalInsightBatches", { keyPath: "id" });
          store.createIndex("run_id", "run_id", { unique: false });
          store.createIndex("fetched_at", "fetched_at", { unique: false });
          store.createIndex("note_key", "note_key", { unique: false });
        }

        if (oldVersion > 0 && oldVersion < 3) {
          migrateRunsToQueryKeys(transaction);
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error("Could not open the local database."));
      request.onblocked = () => reject(new Error("The database is blocked by another open extension window. Close other SciSpace Collector panels and retry."));
    }).catch(error => {
      dbPromise = null;
      throw error;
    });

    return dbPromise;
  }

  // ---------------------------------------------------------------------------
  // Search runs
  // ---------------------------------------------------------------------------

  function extractPaperArray(response) {
    if (Array.isArray(response?.data)) return response.data;
    if (Array.isArray(response?.data?.data)) return response.data.data;
    if (Array.isArray(response?.results)) return response.results;
    return [];
  }

  // Creates the run, or refreshes the existing run for the same query.
  async function startSearchRun(input) {
    const db = await openDB();
    const tx = db.transaction(["searchRuns", "searchResults", "meta"], "readwrite");
    const done = transactionToPromise(tx);
    const store = tx.objectStore("searchRuns");
    const id = queryKeyFor(input.query, input.language, input.model_variant);
    const existing = await requestToPromise(store.get(id));
    const previousRows = existing
      ? await requestToPromise(tx.objectStore("searchResults").index("run_id").getAll(id))
      : [];
    previousRows.sort((a, b) => (Number(a.page) - Number(b.page)) || (Number(a.result_index) - Number(b.result_index)));
    const derivedPrevious = [...new Set(previousRows.map(row => row.unique_id).filter(Boolean))];
    const now = new Date().toISOString();
    const previousUniqueIds = derivedPrevious.length
      ? derivedPrevious
      : (Array.isArray(existing?.unique_ids) ? existing.unique_ids : []);

    const run = {
      id,
      query_key: id,
      query: input.query,
      language: input.language,
      model_variant: input.model_variant,
      page_start: input.page_start,
      page_end: input.page_end,
      delay_ms: input.delay_ms,
      status: "running",
      pages_completed: 0,
      paper_count: 0,
      unique_ids: [],
      previous_unique_ids: previousUniqueIds,
      last_delta: existing?.last_delta ?? null,
      run_count: (Number(existing?.run_count) || 0) + 1,
      first_started_at: existing?.first_started_at || existing?.started_at || now,
      started_at: now,
      completed_at: null,
      errors: []
    };

    store.put(run);
    tx.objectStore("meta").put({ key: "latest_run_id", value: id });
    await done;
    return { run, existing: existing || null, previousUniqueIds };
  }

  async function updateSearchRun(runId, patch) {
    const db = await openDB();
    const tx = db.transaction("searchRuns", "readwrite");
    const done = transactionToPromise(tx);
    const store = tx.objectStore("searchRuns");
    const current = await requestToPromise(store.get(runId));
    if (!current) throw new Error(`Search run ${runId} was not found.`);
    store.put({ ...current, ...patch });
    await done;
  }

  async function getSearchRun(runId) {
    const db = await openDB();
    const tx = db.transaction("searchRuns", "readonly");
    const done = transactionToPromise(tx);
    const row = await requestToPromise(tx.objectStore("searchRuns").get(runId));
    await done;
    return row || null;
  }

  // Replaces the stored snapshot of one page: stale result rows from an
  // earlier run with a longer result list are removed before writing.
  async function saveSearchPage(runId, page, response) {
    const db = await openDB();
    const items = extractPaperArray(response);
    const now = new Date().toISOString();
    const tx = db.transaction(["papers", "authors", "searchResults", "vectorPages"], "readwrite");
    const done = transactionToPromise(tx);
    const papersStore = tx.objectStore("papers");
    const authorsStore = tx.objectStore("authors");
    const resultsStore = tx.objectStore("searchResults");

    const staleRows = await requestToPromise(resultsStore.index("run_id").getAll(runId));
    staleRows.filter(row => row.page === page).forEach(row => resultsStore.delete(row.id));

    items.forEach((item, index) => {
      const uniqueId = item?.unique_id;
      if (!uniqueId) return;

      papersStore.put({
        id: item.id ?? null,
        unique_id: uniqueId,
        title: item.title ?? null,
        full_slug: item.full_slug ?? null,
        scispace_url: item.full_slug ? `https://scispace.com/papers/${item.full_slug}` : (item.paper_url ?? null),
        paper_url: item.paper_url ?? null,
        doi: item.doi ?? null,
        date: item.date ?? null,
        publication_type: item.publication_type ?? null,
        is_oa: item.is_oa ?? null,
        is_archived: item.is_archived ?? null,
        citations_total: item.metrics?.citations?.total ?? null,
        journal_json: item.journal ?? null,
        conference_series_json: item.conference_series ?? null,
        affiliations_json: item.affiliations ?? null,
        paper_urls_json: item.paper_urls ?? null,
        abstract: item.abstract ?? null,
        tldr_raw: item.tldr ?? null,
        authors_json: item.authors ?? null,
        updated_at: now,
        raw_json: item
      });

      const authorBlock = item.authors ?? null;
      const authorList = Array.isArray(authorBlock?.data) ? authorBlock.data : [];
      authorList.forEach((author, authorIndex) => {
        authorsStore.put({
          id: `${uniqueId}:${authorIndex}`,
          paper_id: item.id ?? null,
          paper_unique_id: uniqueId,
          author_index: authorIndex,
          author_id: author.id ?? null,
          author_unique_id: author.unique_id ?? null,
          display_name: author.display_name ?? null,
          slug: author.slug ?? null,
          full_slug: author.full_slug ?? null,
          raw_author_json: author,
          authors_block_json: authorBlock,
          updated_at: now
        });
      });

      resultsStore.put({
        id: `${runId}:${page}:${index}`,
        run_id: runId,
        page,
        result_index: index,
        unique_id: uniqueId,
        title: item.title ?? null,
        doi: item.doi ?? null,
        date: item.date ?? null,
        fetched_at: now
      });
    });

    tx.objectStore("vectorPages").put({
      id: `${runId}:${page}`,
      run_id: runId,
      page,
      total: response?.total ?? null,
      result_count: items.length,
      fetched_at: now,
      response_json: response
    });

    await done;
    return items.filter(item => item?.unique_id).length;
  }

  // Removes stored pages of a run that fall outside the selected page range,
  // so a re-run with a narrower range does not keep stale results.
  async function clearRunPagesOutside(runId, pageStart, pageEnd) {
    const db = await openDB();
    const tx = db.transaction(["searchResults", "vectorPages"], "readwrite");
    const done = transactionToPromise(tx);
    const resultsStore = tx.objectStore("searchResults");
    const pagesStore = tx.objectStore("vectorPages");

    const resultRows = await requestToPromise(resultsStore.index("run_id").getAll(runId));
    resultRows
      .filter(row => row.page < pageStart || row.page > pageEnd)
      .forEach(row => resultsStore.delete(row.id));

    const pageRows = await requestToPromise(pagesStore.index("run_id").getAll(runId));
    pageRows
      .filter(row => row.page < pageStart || row.page > pageEnd)
      .forEach(row => pagesStore.delete(row.id));

    await done;
  }

  async function getUniqueIdsForRun(runId) {
    const db = await openDB();
    const tx = db.transaction("searchResults", "readonly");
    const done = transactionToPromise(tx);
    const rows = await requestToPromise(tx.objectStore("searchResults").index("run_id").getAll(runId));
    await done;
    rows.sort((a, b) => (Number(a.page) - Number(b.page)) || (Number(a.result_index) - Number(b.result_index)));
    return [...new Set(rows.map(row => row.unique_id).filter(Boolean))];
  }

  // ---------------------------------------------------------------------------
  // Column data
  // ---------------------------------------------------------------------------

  async function saveColumnResults(cells) {
    const list = Array.isArray(cells) ? cells : [];
    if (!list.length) return 0;
    const db = await openDB();
    const papers = await getAllFromStore("papers");
    const paperIdByUniqueId = new Map(papers.filter(paper => paper?.unique_id).map(paper => [paper.unique_id, paper.id ?? null]));
    const tx = db.transaction("columnData", "readwrite");
    const done = transactionToPromise(tx);
    const store = tx.objectStore("columnData");
    const now = new Date().toISOString();
    let saved = 0;

    for (const cell of list) {
      if (!cell?.uniqueId || !cell?.key || !isColumnEntry(cell.result)) continue;
      store.put({
        // search_term is request context only; it is deliberately NOT part of this ID.
        id: columnCellId(cell.uniqueId, cell.key),
        paper_id: paperIdByUniqueId.get(cell.uniqueId) ?? null,
        unique_id: cell.uniqueId,
        key: cell.key,
        request_search_term: cell.searchTerm || null,
        data: cell.result.data ?? null,
        context_map: cell.result.context_map ?? {},
        fetched_at: now,
        raw_json: cell.result
      });
      saved += 1;
    }

    await done;
    return saved;
  }

  async function saveColumnResult(key, searchTerm, uniqueId, result) {
    await saveColumnResults([{ key, searchTerm, uniqueId, result }]);
  }

  async function getStoredColumnCellIds() {
    const rows = await getAllFromStore("columnData");
    return rows.map(row => row.id).filter(Boolean);
  }

  // Rows whose request_search_term matches the supplied term, via the
  // request_search_term index (used to detect questions missing core columns).
  async function getColumnCellsByRequestTerm(searchTerm) {
    const term = typeof searchTerm === "string" ? searchTerm : "";
    if (!term) return [];
    const db = await openDB();
    const tx = db.transaction("columnData", "readonly");
    const store = tx.objectStore("columnData");
    if (!store.indexNames.contains("request_search_term")) return [];
    return requestToPromise(store.index("request_search_term").getAll(term));
  }

  // ---------------------------------------------------------------------------
  // Global insights
  // ---------------------------------------------------------------------------

  // SciSpace's global insight response carries the summary text and a
  // context_map keyed by footnote number ("1".."5"). Only the identifiers of
  // the papers actually present in context_map are kept; nothing is inferred
  // from position or from the requested paper list.
  function extractGlobalInsightCitations(response) {
    const contextMap = response?.context_map;
    const citations = {};
    if (!contextMap || typeof contextMap !== "object" || Array.isArray(contextMap)) return citations;
    for (const [key, entry] of Object.entries(contextMap)) {
      if (!/^\d+$/.test(key)) continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const uniqueId = typeof entry.unique_id === "string" && entry.unique_id ? entry.unique_id : null;
      const fullSlug = typeof entry.full_slug === "string" && entry.full_slug ? entry.full_slug : null;
      if (!uniqueId && !fullSlug) continue;
      citations[key] = { unique_id: uniqueId, full_slug: fullSlug };
    }
    return citations;
  }

  function buildGlobalInsightRecord(run, input) {
    const response = input?.response ?? {};
    const body = response?.global_insight !== undefined ? response : (response?.data ?? response);
    const insightText = typeof body?.global_insight === "string" ? body.global_insight : "";
    return {
      run_id: run.id,
      query: String(run.query ?? ""),
      language: run.language || "en",
      model_variant: run.model_variant || "V1",
      paper_unique_ids: Array.isArray(input?.ids) ? input.ids.slice(0, 5) : [],
      entity_full_slugs: Array.isArray(input?.entity_full_slugs) ? input.entity_full_slugs.slice(0, 5) : [],
      global_insight: insightText,
      citations: extractGlobalInsightCitations(body),
      fetched_at: new Date().toISOString()
    };
  }

  async function saveGlobalInsight(record) {
    if (!record?.run_id) throw new Error("A global insight needs a run_id.");
    const db = await openDB();
    const tx = db.transaction("globalInsights", "readwrite");
    const done = transactionToPromise(tx);
    tx.objectStore("globalInsights").put(record);
    await done;
    return record;
  }

  async function getGlobalInsight(runId) {
    const db = await openDB();
    const tx = db.transaction("globalInsights", "readonly");
    const done = transactionToPromise(tx);
    const row = await requestToPromise(tx.objectStore("globalInsights").get(runId));
    await done;
    return row || null;
  }

  // Deterministic key for one picked group of up to five papers in a run.
  function globalInsightBatchId(runId, uniqueIds) {
    const ids = Array.isArray(uniqueIds) ? uniqueIds.map(String) : [];
    return JSON.stringify([String(runId), ids]);
  }

  async function saveGlobalInsightBatch(record) {
    if (!record?.id || !record?.run_id) {
      throw new Error("A global insight batch needs id and run_id.");
    }
    const db = await openDB();
    const tx = db.transaction("globalInsightBatches", "readwrite");
    const done = transactionToPromise(tx);
    tx.objectStore("globalInsightBatches").put(record);
    await done;
    return record;
  }

  async function getGlobalInsightBatch(id) {
    if (!id) return null;
    const db = await openDB();
    const tx = db.transaction("globalInsightBatches", "readonly");
    const done = transactionToPromise(tx);
    const row = await requestToPromise(tx.objectStore("globalInsightBatches").get(id));
    await done;
    return row || null;
  }

  async function getGlobalInsightBatches() {
    const rows = await getAllFromStore("globalInsightBatches");
    rows.sort((a, b) => String(b.fetched_at || "").localeCompare(String(a.fetched_at || "")));
    return rows;
  }

  async function getPapersByIds(uniqueIds) {
    const ids = Array.isArray(uniqueIds) ? uniqueIds.filter(Boolean) : [];
    if (!ids.length) return [];
    const db = await openDB();
    const tx = db.transaction("papers", "readonly");
    const done = transactionToPromise(tx);
    const store = tx.objectStore("papers");
    const rows = await Promise.all(ids.map(uniqueId => requestToPromise(store.get(uniqueId))));
    await done;
    return rows.filter(Boolean);
  }

  // ---------------------------------------------------------------------------
  // Zotero integration
  // ---------------------------------------------------------------------------

  // DOIs are matched case-insensitively and without URL/doi: prefixes, the
  // same way Zotero stores and queries them.
  function normalizeZoteroDoi(value) {
    return String(value ?? "")
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\/(dx\.)?doi\.org\//, "")
      .replace(/^doi:\s*/, "")
      .replace(/\s+/g, "");
  }

  function zoteroCollectionId(libraryId, runId) {
    return JSON.stringify([String(libraryId), String(runId)]);
  }

  function zoteroItemId(libraryId, uniqueId) {
    return JSON.stringify([String(libraryId), String(uniqueId)]);
  }

  function zoteroIndexId(libraryId, itemKey) {
    return JSON.stringify([String(libraryId), String(itemKey)]);
  }

  async function getMetaValue(key) {
    const db = await openDB();
    const tx = db.transaction("meta", "readonly");
    const done = transactionToPromise(tx);
    const row = await requestToPromise(tx.objectStore("meta").get(key));
    await done;
    return row ? row.value : null;
  }

  async function setMetaValue(key, value) {
    if (!key) throw new Error("A meta key is required.");
    const db = await openDB();
    const tx = db.transaction("meta", "readwrite");
    const done = transactionToPromise(tx);
    if (value === null || value === undefined) tx.objectStore("meta").delete(key);
    else tx.objectStore("meta").put({ key, value });
    await done;
  }

  async function getZoteroApiKey() {
    const value = await getMetaValue("zotero_api_key");
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  async function saveZoteroApiKey(value) {
    const trimmed = String(value ?? "").trim();
    if (!trimmed) throw new Error("A Zotero API key is required.");
    await setMetaValue("zotero_api_key", trimmed);
    return trimmed;
  }

  async function clearZoteroApiKey() {
    await setMetaValue("zotero_api_key", null);
  }

  async function getZoteroLibraries() {
    const rows = await getAllFromStore("zoteroLibraries");
    rows.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
    return rows;
  }

  async function replaceZoteroLibraries(rows) {
    const list = Array.isArray(rows) ? rows.filter(row => row?.id) : [];
    const db = await openDB();
    const tx = db.transaction("zoteroLibraries", "readwrite");
    const done = transactionToPromise(tx);
    const store = tx.objectStore("zoteroLibraries");
    store.clear();
    list.forEach(row => store.put({ ...row, id: String(row.id) }));
    await done;
    return list.length;
  }

  async function saveZoteroLibrary(row) {
    if (!row?.id) throw new Error("A Zotero library needs an id.");
    const db = await openDB();
    const tx = db.transaction("zoteroLibraries", "readwrite");
    const done = transactionToPromise(tx);
    tx.objectStore("zoteroLibraries").put({ ...row, id: String(row.id) });
    await done;
    return row;
  }

  async function getZoteroCollections() {
    const rows = await getAllFromStore("zoteroCollections");
    rows.sort((a, b) => String(b.fetched_at || "").localeCompare(String(a.fetched_at || "")));
    return rows;
  }

  async function getZoteroCollection(libraryId, runId) {
    const db = await openDB();
    const tx = db.transaction("zoteroCollections", "readonly");
    const done = transactionToPromise(tx);
    const row = await requestToPromise(
      tx.objectStore("zoteroCollections").get(zoteroCollectionId(libraryId, runId))
    );
    await done;
    return row || null;
  }

  async function saveZoteroCollection(row) {
    if (!row?.library_id || !row?.run_id || !row?.collection_key) {
      throw new Error("A Zotero collection needs library_id, run_id and collection_key.");
    }
    const record = {
      ...row,
      library_id: String(row.library_id),
      id: zoteroCollectionId(row.library_id, row.run_id)
    };
    const db = await openDB();
    const tx = db.transaction("zoteroCollections", "readwrite");
    const done = transactionToPromise(tx);
    tx.objectStore("zoteroCollections").put(record);
    await done;
    return record;
  }

  async function deleteZoteroCollection(libraryId, runId) {
    const db = await openDB();
    const tx = db.transaction("zoteroCollections", "readwrite");
    const done = transactionToPromise(tx);
    tx.objectStore("zoteroCollections").delete(zoteroCollectionId(libraryId, runId));
    await done;
  }

  async function getZoteroItems() {
    return getAllFromStore("zoteroItems");
  }

  async function getZoteroItemsByLibrary(libraryId) {
    const rows = await getAllFromStore("zoteroItems");
    return rows.filter(row => String(row.library_id) === String(libraryId));
  }

  // One row per [library, paper unique_id]: stores the Zotero item key and
  // the DOI that matched, so items can be updated later from the extension.
  async function saveZoteroItems(rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return 0;
    const db = await openDB();
    const tx = db.transaction("zoteroItems", "readwrite");
    const done = transactionToPromise(tx);
    const store = tx.objectStore("zoteroItems");
    let saved = 0;
    for (const row of list) {
      if (!row?.library_id || !row?.unique_id || !row?.key) continue;
      store.put({
        ...row,
        library_id: String(row.library_id),
        id: zoteroItemId(row.library_id, row.unique_id)
      });
      saved += 1;
    }
    await done;
    return saved;
  }

  // Full mirror of the Zotero top-level items seen during the last sync, so
  // DOI/title lookups do not need to re-download the whole library. The
  // library row stores the `Last-Modified-Version` used by `since=`.
  async function getZoteroIndexByLibrary(libraryId) {
    const rows = await getAllFromStore("zoteroIndex");
    return rows.filter(row => String(row.library_id) === String(libraryId));
  }

  async function saveZoteroIndexRows(rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return 0;
    const db = await openDB();
    const tx = db.transaction("zoteroIndex", "readwrite");
    const done = transactionToPromise(tx);
    const store = tx.objectStore("zoteroIndex");
    let saved = 0;
    for (const row of list) {
      if (!row?.library_id || !row?.key) continue;
      store.put({
        ...row,
        library_id: String(row.library_id),
        id: zoteroIndexId(row.library_id, row.key)
      });
      saved += 1;
    }
    await done;
    return saved;
  }

  async function replaceZoteroIndexForLibrary(libraryId, rows) {
    const existing = await getZoteroIndexByLibrary(libraryId);
    const list = Array.isArray(rows) ? rows.filter(row => row?.key) : [];
    const db = await openDB();
    const tx = db.transaction("zoteroIndex", "readwrite");
    const done = transactionToPromise(tx);
    const store = tx.objectStore("zoteroIndex");
    existing.forEach(row => store.delete(row.id));
    for (const row of list) {
      store.put({
        ...row,
        library_id: String(libraryId),
        id: zoteroIndexId(libraryId, row.key)
      });
    }
    await done;
    return list.length;
  }

  async function deleteZoteroIndexKeys(libraryId, keys) {
    const list = Array.isArray(keys) ? keys.filter(Boolean) : [];
    if (!list.length) return 0;
    const db = await openDB();
    const tx = db.transaction("zoteroIndex", "readwrite");
    const done = transactionToPromise(tx);
    const store = tx.objectStore("zoteroIndex");
    list.forEach(key => store.delete(zoteroIndexId(libraryId, key)));
    await done;
    return list.length;
  }

  async function deleteZoteroItemsByKeys(libraryId, keys) {
    const listed = new Set((Array.isArray(keys) ? keys : []).filter(Boolean).map(String));
    if (!listed.size) return 0;
    const rows = await getZoteroItemsByLibrary(libraryId);
    const remove = rows.filter(row => listed.has(String(row.key)));
    if (!remove.length) return 0;
    const db = await openDB();
    const tx = db.transaction("zoteroItems", "readwrite");
    const done = transactionToPromise(tx);
    const store = tx.objectStore("zoteroItems");
    remove.forEach(row => store.delete(row.id));
    await done;
    return remove.length;
  }

  // ---------------------------------------------------------------------------
  // Generic store helpers
  // ---------------------------------------------------------------------------

  async function getAllFromStore(storeName) {
    const db = await openDB();
    const tx = db.transaction(storeName, "readonly");
    const done = transactionToPromise(tx);
    const rows = await requestToPromise(tx.objectStore(storeName).getAll());
    await done;
    return rows;
  }

  async function getLatestRun() {
    const runs = await getAllFromStore("searchRuns");
    runs.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
    return runs[0] || null;
  }

  async function getCounts() {
    const db = await openDB();
    const tx = db.transaction(STORE_NAMES, "readonly");
    const done = transactionToPromise(tx);
    const counts = {};
    const requests = STORE_NAMES.map(name => requestToPromise(tx.objectStore(name).count()));
    const values = await Promise.all(requests);
    STORE_NAMES.forEach((name, index) => { counts[name] = values[index]; });
    await done;
    return counts;
  }

  async function exportBackup() {
    const stores = {};
    for (const name of STORE_NAMES) stores[name] = await getAllFromStore(name);
    // The Zotero API key is a secret and never leaves the browser in a backup.
    stores.meta = (Array.isArray(stores.meta) ? stores.meta : []).filter(row => row?.key !== "zotero_api_key");
    return {
      format: "scispace-research-collector-backup",
      format_version: 6,
      exported_at: new Date().toISOString(),
      database_name: DB_NAME,
      stores
    };
  }

  async function importBackup(backup, replaceExisting = false) {
    if (backup?.format !== "scispace-research-collector-backup" || !backup.stores) {
      throw new Error("This file is not a SciSpace Research Collector backup.");
    }

    const incoming = backup.stores;
    const db = await openDB();

    // Columns: normalize legacy (v1) rows and collapse to one row per [unique_id, key].
    const existingPapers = replaceExisting ? [] : await getAllFromStore("papers");
    const importedPapers = Array.isArray(incoming.papers) ? incoming.papers : [];
    const paperIdByUniqueId = new Map(
      [...existingPapers, ...importedPapers]
        .filter(paper => paper?.unique_id)
        .map(paper => [paper.unique_id, paper.id ?? null])
    );

    const columnRowsById = new Map();
    if (!replaceExisting) {
      for (const row of await getAllFromStore("columnData")) {
        const normalized = normalizeColumnRecord(row, paperIdByUniqueId);
        if (normalized) columnRowsById.set(normalized.id, normalized);
      }
    }
    for (const row of (Array.isArray(incoming.columnData) ? incoming.columnData : [])) {
      const normalized = normalizeColumnRecord(row, paperIdByUniqueId);
      if (!normalized) continue;
      const previous = columnRowsById.get(normalized.id);
      if (!previous || columnRecordIsNewer(normalized, previous)) columnRowsById.set(normalized.id, normalized);
    }

    // Search runs: collapse legacy duplicate queries into one run per query.
    const runConsolidated = consolidateRuns(
      Array.isArray(incoming.searchRuns) ? incoming.searchRuns : [],
      Array.isArray(incoming.searchResults) ? incoming.searchResults : [],
      Array.isArray(incoming.vectorPages) ? incoming.vectorPages : []
    );

    const existingRuns = replaceExisting ? [] : await getAllFromStore("searchRuns");
    const existingRunsById = new Map(existingRuns.map(run => [run.id, run]));
    const finalRuns = runConsolidated.runs.map(run => {
      const previous = existingRunsById.get(run.id);
      if (!previous) return run;
      const newer = String(run.started_at || "").localeCompare(String(previous.started_at || "")) >= 0 ? run : previous;
      const firstTimes = [previous.first_started_at || previous.started_at, run.first_started_at || run.started_at].filter(Boolean).sort();
      return {
        ...previous,
        ...newer,
        id: run.id,
        query_key: run.id,
        first_started_at: firstTimes[0] || null,
        run_count: Math.max(Number(previous.run_count) || 1, Number(run.run_count) || 1),
        last_delta: newer.last_delta ?? previous.last_delta ?? null
      };
    });

    const tx = db.transaction(STORE_NAMES, "readwrite");
    const done = transactionToPromise(tx);

    if (replaceExisting) STORE_NAMES.forEach(name => tx.objectStore(name).clear());

    for (const name of ["papers", "authors"]) {
      const rows = Array.isArray(incoming[name]) ? incoming[name] : [];
      const store = tx.objectStore(name);
      rows.forEach(row => store.put(row));
    }

    finalRuns.forEach(run => tx.objectStore("searchRuns").put(run));
    runConsolidated.results.forEach(row => tx.objectStore("searchResults").put(row));
    runConsolidated.pages.forEach(page => tx.objectStore("vectorPages").put(page));
    columnRowsById.forEach(row => tx.objectStore("columnData").put(row));
    for (const row of (Array.isArray(incoming.globalInsights) ? incoming.globalInsights : [])) {
      if (row?.run_id) tx.objectStore("globalInsights").put(row);
    }

    for (const name of ["zoteroLibraries", "zoteroCollections", "zoteroItems", "zoteroIndex"]) {
      const rows = Array.isArray(incoming[name]) ? incoming[name] : [];
      const store = tx.objectStore(name);
      for (const row of rows) {
        if (!row?.id) continue;
        if (name === "zoteroCollections" && !row.collection_key) continue;
        if (name === "zoteroItems" && (!row.key || !row.unique_id)) continue;
        if (name === "zoteroIndex" && !row.key) continue;
        store.put(row);
      }
    }

    for (const row of (Array.isArray(incoming.globalInsightBatches) ? incoming.globalInsightBatches : [])) {
      if (!row?.id || !row?.run_id) continue;
      tx.objectStore("globalInsightBatches").put(row);
    }

    for (const row of (Array.isArray(incoming.meta) ? incoming.meta : [])) {
      if (!row?.key) continue;
      if (row.key === "zotero_api_key") continue;
      if (row.key === "latest_run_id" && runConsolidated.idByOldId.has(row.value)) {
        tx.objectStore("meta").put({ ...row, value: runConsolidated.idByOldId.get(row.value) });
      } else {
        tx.objectStore("meta").put(row);
      }
    }

    await done;
  }

  async function clearAll() {
    const db = await openDB();
    const tx = db.transaction(STORE_NAMES, "readwrite");
    const done = transactionToPromise(tx);
    STORE_NAMES.forEach(name => tx.objectStore(name).clear());
    await done;
  }

  window.SciSpaceDB = {
    DB_NAME,
    DB_VERSION,
    STORE_NAMES,
    normalizeQueryText,
    queryKeyFor,
    columnCellId,
    extractPaperArray,
    extractColumnCells,
    startSearchRun,
    updateSearchRun,
    saveSearchPage,
    clearRunPagesOutside,
    getUniqueIdsForRun,
    getSearchRun,
    saveColumnResults,
    saveColumnResult,
    getStoredColumnCellIds,
    getColumnCellsByRequestTerm,
    extractGlobalInsightCitations,
    buildGlobalInsightRecord,
    saveGlobalInsight,
    getGlobalInsight,
    globalInsightBatchId,
    saveGlobalInsightBatch,
    getGlobalInsightBatch,
    getGlobalInsightBatches,
    getPapersByIds,
    normalizeZoteroDoi,
    zoteroCollectionId,
    zoteroItemId,
    zoteroIndexId,
    getMetaValue,
    setMetaValue,
    getZoteroApiKey,
    saveZoteroApiKey,
    clearZoteroApiKey,
    getZoteroLibraries,
    replaceZoteroLibraries,
    saveZoteroLibrary,
    getZoteroCollections,
    getZoteroCollection,
    saveZoteroCollection,
    deleteZoteroCollection,
    getZoteroItems,
    getZoteroItemsByLibrary,
    saveZoteroItems,
    getZoteroIndexByLibrary,
    saveZoteroIndexRows,
    replaceZoteroIndexForLibrary,
    deleteZoteroIndexKeys,
    deleteZoteroItemsByKeys,
    getAllFromStore,
    getLatestRun,
    getCounts,
    exportBackup,
    importBackup,
    clearAll
  };
})();
