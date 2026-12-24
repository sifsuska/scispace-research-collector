(() => {
  "use strict";

  const DB_NAME = "SciSpaceResearchCollector";
  const DB_VERSION = 1;
  const STORE_NAMES = [
    "papers",
    "authors",
    "searchRuns",
    "searchResults",
    "vectorPages",
    "columnData",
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

  function openDB() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = event => {
        const db = event.target.result;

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
          store.createIndex("unique_id", "unique_id", { unique: false });
          store.createIndex("key", "key", { unique: false });
          store.createIndex("search_term", "search_term", { unique: false });
        }

        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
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

  function extractPaperArray(response) {
    if (Array.isArray(response?.data)) return response.data;
    if (Array.isArray(response?.data?.data)) return response.data.data;
    if (Array.isArray(response?.results)) return response.results;
    return [];
  }

  async function putSearchRun(run) {
    const db = await openDB();
    const tx = db.transaction(["searchRuns", "meta"], "readwrite");
    const done = transactionToPromise(tx);
    tx.objectStore("searchRuns").put(run);
    tx.objectStore("meta").put({ key: "latest_run_id", value: run.id });
    await done;
    return run;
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

  async function saveSearchPage(runId, page, response) {
    const db = await openDB();
    const items = extractPaperArray(response);
    const now = new Date().toISOString();
    const tx = db.transaction(["papers", "authors", "searchResults", "vectorPages"], "readwrite");
    const done = transactionToPromise(tx);
    const papersStore = tx.objectStore("papers");
    const authorsStore = tx.objectStore("authors");
    const resultsStore = tx.objectStore("searchResults");

    items.forEach((item, index) => {
      const uniqueId = item?.unique_id;
      if (!uniqueId) return;

      papersStore.put({
        id: item.id ?? null,
        unique_id: uniqueId,
        title: item.title ?? null,
        full_slug: item.full_slug ?? null,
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

  async function getUniqueIdsForRun(runId) {
    const db = await openDB();
    const tx = db.transaction("searchResults", "readonly");
    const done = transactionToPromise(tx);
    const rows = await requestToPromise(tx.objectStore("searchResults").index("run_id").getAll(runId));
    await done;
    return [...new Set(rows.map(row => row.unique_id).filter(Boolean))];
  }

  async function saveColumnResult(key, searchTerm, uniqueId, result) {
    const db = await openDB();
    const tx = db.transaction("columnData", "readwrite");
    const done = transactionToPromise(tx);
    tx.objectStore("columnData").put({
      id: JSON.stringify([uniqueId, key, searchTerm]),
      unique_id: uniqueId,
      key,
      search_term: searchTerm,
      data: result?.data ?? null,
      context_map: result?.context_map ?? {},
      fetched_at: new Date().toISOString(),
      raw_json: result
    });
    await done;
  }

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
    return {
      format: "scispace-research-collector-backup",
      format_version: 1,
      exported_at: new Date().toISOString(),
      database_name: DB_NAME,
      stores
    };
  }

  async function importBackup(backup, replaceExisting = false) {
    if (backup?.format !== "scispace-research-collector-backup" || !backup.stores) {
      throw new Error("This file is not a SciSpace Research Collector backup.");
    }

    const db = await openDB();
    const tx = db.transaction(STORE_NAMES, "readwrite");
    const done = transactionToPromise(tx);

    if (replaceExisting) {
      STORE_NAMES.forEach(name => tx.objectStore(name).clear());
    }

    for (const name of STORE_NAMES) {
      const rows = Array.isArray(backup.stores[name]) ? backup.stores[name] : [];
      const store = tx.objectStore(name);
      rows.forEach(row => store.put(row));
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
    STORE_NAMES,
    extractPaperArray,
    putSearchRun,
    updateSearchRun,
    saveSearchPage,
    getUniqueIdsForRun,
    saveColumnResult,
    getAllFromStore,
    getLatestRun,
    getCounts,
    exportBackup,
    importBackup,
    clearAll
  };
})();
