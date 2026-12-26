(() => {
  "use strict";

  const COLUMNS = [
    { key: "insights", display_name: "Insights" },
    { key: "tldr", display_name: "TL;DR" },
    { key: "conclusions", display_name: "Conclusions" },
    { key: "summarized_abstract", display_name: "Summarized Abstract" },
    { key: "results", display_name: "Results" },
    { key: "summarized_introduction", display_name: "Summarized Introduction" },
    { key: "methods_used", display_name: "Methods Used" },
    { key: "literature_survey", display_name: "Literature Survey" },
    { key: "limitations", display_name: "Limitations" },
    { key: "contributions", display_name: "Contributions" },
    { key: "practical_implications", display_name: "Practical Implications" },
    { key: "objectives", display_name: "Objectives" },
    { key: "findings", display_name: "Findings" },
    { key: "research_gap", display_name: "Research Gap" },
    { key: "future_research", display_name: "Future Research" },
    { key: "dependent_variables", display_name: "Dependent Variables" },
    { key: "independent_variables", display_name: "Independent Variables" },
    { key: "dataset", display_name: "Dataset" },
    { key: "population_sample", display_name: "Population Sample" },
    { key: "problem_statement", display_name: "Problem Statement" },
    { key: "challenges", display_name: "Challenges" },
    { key: "applications", display_name: "Applications" }
  ];

  const BULK_COLUMNS_ENDPOINT = "/api/paper-info/columns/bulk-data";
  const COLUMN_DATA_ENDPOINT = "/api/paper-info/columns/data";
  const GLOBAL_INSIGHTS_ENDPOINT = "/api/paper-info/global-insights";
  const ZOTERO_API_BASE = "https://api.zotero.org";
  const ZOTERO_PAGE_SIZE = 100;
  const ZOTERO_DEFAULT_BACKOFF_MS = 60000;

  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  let stopRequested = false;
  let activeApiRequest = null;
  let taskRunning = false;
  let toastTimer = null;
  let pendingRunSelection = null;
  let runsCache = [];

  const VECTOR_PAGES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const CORE_COLUMN_KEYS = ["insights", "tldr", "conclusions", "results"];
  const CORE_BUSY_WAIT_MS = 60000;

  let coreQueue = [];
  let coreQueueRunning = false;
  let coreRequestCount = 0;
  let insightRunning = false;

  let insightListState = { rows: [], paperById: new Map() };
  let zoteroBatchesCache = [];
  let zoteroAbortController = null;
  let zoteroLastRequestAt = 0;
  let zoteroLibrariesCache = [];
  let zoteroCollectionsCache = [];
  let zoteroDoiRenderToken = 0;
  let notePaperRenderToken = 0;

  class QueueStopError extends Error {
    constructor() {
      super("Queue stopped.");
    }
  }

  class ZoteroApiError extends Error {
    constructor(message, status = null, data = null) {
      super(message);
      this.name = "ZoteroApiError";
      this.status = status;
      this.data = data;
    }
  }

  function coreQueueHasPending() {
    return coreQueue.some(item => item.status === "pending");
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function isSciSpaceUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === "https:" &&
        (url.hostname === "scispace.com" || url.hostname.endsWith(".scispace.com"));
    } catch {
      return false;
    }
  }

  function showToast(message, isError = false) {
    const toast = $("#toast");
    toast.textContent = message;
    toast.classList.toggle("error", isError);
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 4200);
  }

  function setBadge(text, kind = "muted") {
    const badge = $("#connectionBadge");
    badge.textContent = text;
    badge.className = `badge badge-${kind}`;
  }

  function setTaskRunning(value) {
    taskRunning = value;
    $("#startCrawl").disabled = value;
    $("#fetchColumns").disabled = value;
    $("#stopTask").disabled = !value;
    $("#scanCoreQueue").disabled = value;
    $("#runCoreQueue").disabled = value || coreQueueRunning || !coreQueueHasPending();
    $("#fetchInsight").disabled = value;
    $("#fetchInsightBlocks").disabled = value;
    $("#fetchMissingInsights").disabled = value;
    $$(".zotero-action").forEach(button => { button.disabled = value; });
    $("#stopZoteroTask").disabled = !value;
    $("#clearZoteroKey").disabled = value || $("#zoteroKeyStatus")?.dataset.saved !== "true";
    $$(".run-rerun").forEach(button => { button.disabled = value; });
  }

  function clampInteger(value, minimum, maximum, fallback) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(maximum, Math.max(minimum, parsed));
  }

  function safeDelay(input) {
    const value = clampInteger(input.value, 500, 60000, 1000);
    input.value = String(value);
    return value;
  }

  async function getActiveSciSpaceTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !isSciSpaceUrl(tab.url)) {
      throw new Error("Open a SciSpace page in the active tab before collecting data.");
    }
    return tab;
  }

  async function callSciSpaceApi(endpoint, payload) {
    // SciSpace accepts `key` only as a single column-name string. An array
    // (or any non-string value) gets a 404 {"message":"Something went wrong"}.
    if (payload && Object.prototype.hasOwnProperty.call(payload, "key") &&
      (typeof payload.key !== "string" || !payload.key)) {
      throw new Error(`Refusing to send a non-string column key to ${endpoint}.`);
    }
    const tab = await getActiveSciSpaceTab();
    const requestId = crypto.randomUUID();
    activeApiRequest = { tabId: tab.id, requestId };

    let response;
    try {
      response = await chrome.tabs.sendMessage(tab.id, {
        type: "SCISPACE_FETCH",
        requestId,
        endpoint,
        payload
      });
    } catch (error) {
      throw new Error("Could not reach the SciSpace page script. Reload the SciSpace tab once, then retry. " + (error?.message || ""));
    } finally {
      if (activeApiRequest?.requestId === requestId) activeApiRequest = null;
    }

    if (!response?.ok) {
      const detail = response?.data?.message || response?.data?.error || response?.error || "Unknown API error.";
      const statusText = response?.status ? ` (HTTP ${response.status})` : "";
      const failure = new Error(`${detail}${statusText}`);
      failure.status = Number.isInteger(response?.status) ? response.status : null;
      throw failure;
    }
    return response.data;
  }

  async function requestStop() {
    stopRequested = true;
    $("#crawlStatus").textContent = "Stopping after the current request…";
    $("#columnStatus").textContent = "Stopping after the current request…";
    $("#zoteroStatus").textContent = "Stopping after the current request…";
    if (coreQueueRunning) $("#queueStatus").textContent = "Stopping after the current request…";
    if (insightRunning) $("#insightStatus").textContent = "Stopping after the current request…";
    if (zoteroAbortController) {
      try { zoteroAbortController.abort(); } catch { /* already finished */ }
    }
    const active = activeApiRequest;
    if (active) {
      try {
        await chrome.tabs.sendMessage(active.tabId, {
          type: "SCISPACE_CANCEL",
          requestId: active.requestId
        });
      } catch {
        // The request may have completed or the page may have navigated.
      }
    }
  }

  function setTab(tabName) {
    $$(".tab-button").forEach(button => button.classList.toggle("active", button.dataset.tab === tabName));
    $$(".tab-panel").forEach(panel => panel.classList.toggle("active", panel.id === `tab-${tabName}`));
    if (tabName === "database" || tabName === "insights" || tabName === "zotero") void refreshDatabase();
  }

  function renderColumnChecklist() {
    const target = $("#columnChecklist");
    target.innerHTML = COLUMNS.map((column, index) => `
      <label class="column-option">
        <input type="checkbox" value="${column.key}"${index < 5 ? " checked" : ""}>
        <span>${column.display_name}</span>
      </label>
    `).join("");
    target.addEventListener("change", updateColumnSelectionCount);
    updateColumnSelectionCount();
  }

  function updateColumnSelectionCount() {
    const selected = $$("#columnChecklist input:checked").length;
    $("#columnSelectionCount").textContent = `${selected} of ${COLUMNS.length} selected`;
  }

  function selectedColumns() {
    const selectedKeys = new Set($$("#columnChecklist input:checked").map(input => input.value));
    return COLUMNS.filter(column => selectedKeys.has(column.key));
  }

  function updateColumnStrategyHint() {
    const perPaper = $("#columnStrategy").value !== "per-column";
    $("#batchSize").disabled = perPaper;
    $("#columnStrategyHint").textContent = perPaper
      ? "Requests walk paper by paper; every request asks for exactly one column with a single string key."
      : "Bulk requests send one column for up to N papers (the previous behaviour).";
  }

  // ---------------------------------------------------------------------------
  // Search runs
  // ---------------------------------------------------------------------------

  async function loadRuns() {
    const runs = await SciSpaceDB.getAllFromStore("searchRuns");
    runs.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
    runsCache = runs;
    return runs;
  }

  function shortQuery(query, limit = 70) {
    const text = String(query ?? "");
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
  }

  // One question per non-empty line; blank lines and duplicates (after query
  // normalization) are ignored so the queue has no repeated work.
  function parseQueryLines(value) {
    const seen = new Set();
    const queries = [];
    for (const line of String(value ?? "").split(/\r?\n/)) {
      const query = line.trim();
      if (!query) continue;
      const key = SciSpaceDB.normalizeQueryText(query);
      if (seen.has(key)) continue;
      seen.add(key);
      queries.push(query);
    }
    return queries;
  }

  function applySelectedRun() {
    const select = $("#columnRunSelect");
    const run = runsCache.find(item => item.id === select.value) || null;
    $("#columnSearchTerm").value = run?.query ?? "";
  }

  function renderRunOptions(runs) {
    const select = $("#columnRunSelect");
    if (!select) return;
    if (!runs.length) {
      select.innerHTML = '<option value="">No search run yet — collect a query first</option>';
      select.disabled = true;
      applySelectedRun();
      return;
    }
    select.disabled = false;
    const previous = select.value;
    select.innerHTML = runs.map(run => `
      <option value="${escapeHtml(run.id)}">${escapeHtml(shortQuery(run.query))} · ${Number(run.paper_count || 0)} papers</option>
    `).join("");
    const target = pendingRunSelection && runs.some(run => run.id === pendingRunSelection)
      ? pendingRunSelection
      : (runs.some(run => run.id === previous) ? previous : runs[0].id);
    pendingRunSelection = null;
    select.value = target;
    applySelectedRun();
  }

  function renderRecentRuns(runs) {
    const container = $("#recentRuns");
    if (!runs.length) {
      container.innerHTML = '<p class="muted small">No searches recorded yet.</p>';
      return;
    }
    container.innerHTML = runs.slice(0, 8).map(run => {
      const delta = run.last_delta && (run.last_delta.added?.length || run.last_delta.removed?.length)
        ? `<div class="run-delta">Last re-run: ${run.last_delta.added?.length ? `+${run.last_delta.added.length} new` : "no new papers"}${run.last_delta.removed?.length ? ` · −${run.last_delta.removed.length} dropped` : ""}</div>`
        : "";
      const repeat = Number(run.run_count) > 1 ? ` · ran ${Number(run.run_count)}×` : "";
      return `
        <article class="run-item">
          <div class="run-query" title="${escapeHtml(run.query)}">${escapeHtml(run.query)}</div>
          <div class="run-meta">
            <span>${escapeHtml(run.status || "unknown")} · ${Number(run.paper_count || 0)} papers${repeat}</span>
            <span>${escapeHtml(formatDate(run.started_at))}</span>
          </div>
          ${delta}
          <div class="run-actions">
            <button class="text-button run-rerun" type="button" data-run-id="${escapeHtml(run.id)}"${taskRunning ? " disabled" : ""}>Re-run search</button>
          </div>
        </article>
      `;
    }).join("");
  }

  async function rerunSearch(runId) {
    if (taskRunning) return;
    const run = runsCache.find(item => item.id === runId) || await SciSpaceDB.getSearchRun(runId);
    if (!run) return showToast("That search run no longer exists.", true);

    $("#searchQuery").value = run.query;
    $("#searchLanguage").value = run.language || "en";
    $("#searchDelay").value = String(run.delay_ms || 2000);
    setTab("collect");
    await runVectorCrawl(run);
  }

  // ---------------------------------------------------------------------------
  // Vector search crawl / re-run
  // ---------------------------------------------------------------------------

  async function runVectorCrawl(rerunOf = null) {
    if (taskRunning) return;

    const queries = rerunOf ? [String(rerunOf.query || "").trim()] : parseQueryLines($("#searchQuery").value);
    const language = $("#searchLanguage").value || "en";
    const delayMs = safeDelay($("#searchDelay"));
    const modelVariant = "V1";

    if (!queries.length || !queries[0]) {
      return showToast("Enter at least one research query, one per line.", true);
    }

    try {
      await getActiveSciSpaceTab();
    } catch (error) {
      setBadge("SciSpace tab required", "error");
      return showToast(error.message, true);
    }

    stopRequested = false;
    setTaskRunning(true);

    const totalPages = queries.length * VECTOR_PAGES.length;
    const multiQuestion = queries.length > 1;
    const lastPage = VECTOR_PAGES[VECTOR_PAGES.length - 1];
    const completed = [];
    const failed = [];
    let pagesCompleted = 0;
    let anyRerun = Boolean(rerunOf);

    $("#crawlProgress").max = totalPages;
    $("#crawlProgress").value = 0;
    $("#crawlProgressText").textContent = `0 / ${totalPages}`;
    $("#crawlStatus").textContent = multiQuestion
      ? `Queued ${queries.length} questions…`
      : (rerunOf ? "Re-running this query…" : "Creating search run…");
    $("#crawlDetail").textContent = "Every question is crawled across pages 1–10, one request at a time.";

    try {
      for (let index = 0; index < queries.length; index += 1) {
        if (stopRequested) break;

        const query = queries[index];
        const label = multiQuestion ? `Question ${index + 1} / ${queries.length} · ` : "";
        let run = null;
        let previousUniqueIds = [];
        let terminalError = null;
        let isRerunRun = Boolean(rerunOf);
        let queryPages = 0;

        try {
          const started = await SciSpaceDB.startSearchRun({
            query,
            language,
            model_variant: modelVariant,
            page_start: VECTOR_PAGES[0],
            page_end: lastPage,
            delay_ms: delayMs
          });
          run = started.run;
          pendingRunSelection = run.id;
          previousUniqueIds = started.previousUniqueIds;
          isRerunRun = Boolean(started.existing);
          if (isRerunRun) anyRerun = true;
          $("#crawlStatus").textContent = `${label}${isRerunRun ? `Re-running (run ${run.run_count})…` : "Starting run…"}`;

          // Only pages 1–10 exist; anything else belongs to an older snapshot.
          await SciSpaceDB.clearRunPagesOutside(run.id, VECTOR_PAGES[0], lastPage);

          for (const page of VECTOR_PAGES) {
            if (stopRequested) break;

            $("#crawlStatus").textContent = `${label}Fetching page ${page} of ${VECTOR_PAGES.length}…`;
            $("#crawlDetail").textContent = shortQuery(query, 90);

            try {
              const response = await callSciSpaceApi("/api/vector-search", {
                page,
                q: query,
                language,
                model_variant: modelVariant
              });
              const savedCount = await SciSpaceDB.saveSearchPage(run.id, page, response);
              queryPages += 1;
              pagesCompleted += 1;
              const uniqueIds = await SciSpaceDB.getUniqueIdsForRun(run.id);
              await SciSpaceDB.updateSearchRun(run.id, {
                pages_completed: queryPages,
                paper_count: uniqueIds.length,
                unique_ids: uniqueIds
              });
              $("#crawlProgress").value = pagesCompleted;
              $("#crawlProgressText").textContent = `${pagesCompleted} / ${totalPages}`;
              $("#crawlDetail").textContent = `Page ${page}: ${savedCount} paper records received · ${uniqueIds.length} unique papers in this run.`;
            } catch (error) {
              if (stopRequested || /cancelled/i.test(error.message)) break;
              terminalError = error;
              run.errors.push({ page, message: error.message, at: new Date().toISOString() });
              break;
            }

            if (page < lastPage && !stopRequested) await sleep(delayMs);
          }

          const uniqueIds = await SciSpaceDB.getUniqueIdsForRun(run.id);
          const previousSet = new Set(previousUniqueIds);
          const currentSet = new Set(uniqueIds);
          const delta = {
            added: uniqueIds.filter(uniqueId => !previousSet.has(uniqueId)),
            removed: previousUniqueIds.filter(uniqueId => !currentSet.has(uniqueId)),
            previous_count: previousUniqueIds.length,
            current_count: uniqueIds.length,
            at: new Date().toISOString()
          };
          const status = terminalError ? "failed" : (stopRequested ? "stopped" : "completed");
          await SciSpaceDB.updateSearchRun(run.id, {
            status,
            pages_completed: queryPages,
            paper_count: uniqueIds.length,
            unique_ids: uniqueIds,
            last_delta: delta,
            completed_at: new Date().toISOString(),
            errors: run.errors
          });

          if (terminalError) {
            failed.push({ query, message: terminalError.message, status: Number.isInteger(terminalError.status) ? terminalError.status : null });
          } else if (!stopRequested) {
            completed.push({ query, paperCount: uniqueIds.length, delta });
          }
        } catch (error) {
          if (run?.id) {
            try {
              await SciSpaceDB.updateSearchRun(run.id, {
                status: "failed",
                completed_at: new Date().toISOString(),
                errors: [{ message: error.message, at: new Date().toISOString() }]
              });
            } catch {
              // Preserve the original error for display.
            }
          }
          failed.push({ query, message: error.message, status: Number.isInteger(error.status) ? error.status : null });
        }

        // A 401/403 means the SciSpace session is unusable; stop the queue.
        const lastFailure = failed[failed.length - 1];
        if (!stopRequested && lastFailure && (lastFailure.status === 401 || lastFailure.status === 403)) break;

        if (index < queries.length - 1 && !stopRequested) await sleep(delayMs);
      }

      if (!multiQuestion && completed.length === 1) {
        const done = completed[0];
        const delta = done.delta;
        const deltaText = delta.added.length || delta.removed.length
          ? ` · ${delta.added.length ? `+${delta.added.length} new` : "no new papers"}${delta.removed.length ? `, −${delta.removed.length} dropped` : ""} versus the previous snapshot`
          : " · same paper list as the previous snapshot";
        $("#crawlStatus").textContent = anyRerun ? "Search re-run completed." : "Collection completed.";
        $("#crawlDetail").textContent = `${pagesCompleted} pages completed · ${done.paperCount} unique papers saved${deltaText}.`;
        $("#crawlProgress").value = totalPages;
        $("#crawlProgressText").textContent = `${totalPages} / ${totalPages}`;
        showToast(`Done: ${done.paperCount} unique papers for this query.`);
      } else if (stopRequested) {
        $("#crawlStatus").textContent = "Collection stopped by user.";
        $("#crawlDetail").textContent = `${completed.length} of ${queries.length} questions finished · ${pagesCompleted} pages saved. Unfinished questions keep their previous snapshot.`;
        showToast("Crawl stopped. Completed pages have been saved.");
      } else if (failed.length) {
        $("#crawlStatus").textContent = completed.length
          ? `Finished with ${failed.length} failed question(s).`
          : "Collection failed.";
        $("#crawlDetail").textContent = `${completed.length} of ${queries.length} questions completed · ${pagesCompleted} pages saved · Last error: ${failed[failed.length - 1].message}`;
        showToast(`Crawl error: ${failed[failed.length - 1].message}`, true);
      } else {
        $("#crawlStatus").textContent = `Queue complete: ${queries.length} questions.`;
        $("#crawlDetail").textContent = `${queries.length} questions · ${pagesCompleted} pages · ${completed.reduce((sum, item) => sum + item.paperCount, 0)} paper references saved.`;
        $("#crawlProgress").value = totalPages;
        $("#crawlProgressText").textContent = `${totalPages} / ${totalPages}`;
        showToast(`Queue complete: ${queries.length} questions.`);
      }
    } catch (error) {
      $("#crawlStatus").textContent = "Collection failed.";
      $("#crawlDetail").textContent = error.message;
      showToast(error.message, true);
    } finally {
      setTaskRunning(false);
      await refreshDatabase();
    }
  }

  // ---------------------------------------------------------------------------
  // Generic columns
  // ---------------------------------------------------------------------------

  function columnRequestBase(searchTerm) {
    return {
      search_term: searchTerm,
      language: $("#searchLanguage").value || "en",
      column_type: "GENERIC_COLUMN",
      entity_type: "PAPER",
      model_variant: "V1"
    };
  }

  function extractColumnEntry(response, uniqueId, key) {
    return SciSpaceDB.extractColumnCells(response, uniqueId, [key]).get(key) || null;
  }

  async function runColumnFetch() {
    if (taskRunning) return;

    const columns = selectedColumns();
    const batchSize = clampInteger($("#batchSize").value, 1, 50, 20);
    const delayMs = safeDelay($("#columnDelay"));
    const strategy = $("#columnStrategy").value === "per-column" ? "per-column" : "per-paper";
    const skipStored = $("#skipStoredColumns").checked;
    $("#batchSize").value = String(batchSize);

    if (!columns.length) return showToast("Select at least one generic column.", true);

    let run;
    let uniqueIds;
    let searchTerm;
    try {
      await getActiveSciSpaceTab();
      const selectedRunId = $("#columnRunSelect").value;
      run = selectedRunId ? await SciSpaceDB.getSearchRun(selectedRunId) : null;
      if (!run) run = await SciSpaceDB.getLatestRun();
      if (!run) throw new Error("There is no vector-search run yet. Collect search pages first.");
      searchTerm = String(run.query || "").trim();
      if (!searchTerm) throw new Error("The selected run has no query text to send as the search term.");
      $("#columnSearchTerm").value = searchTerm;
      uniqueIds = await SciSpaceDB.getUniqueIdsForRun(run.id);
      if (!uniqueIds.length) throw new Error("That search run has no paper IDs to query.");
    } catch (error) {
      return showToast(error.message, true);
    }

    return strategy === "per-column"
      ? runColumnFetchPerColumn({ run, uniqueIds, columns, searchTerm, batchSize, delayMs, skipStored })
      : runColumnFetchPerPaper({ run, uniqueIds, columns, searchTerm, delayMs, skipStored });
  }

  // Paper-major strategy: every paper is the "row" and its selected columns are
  // requested one at a time for that row. SciSpace can reuse one paper's
  // context across its columns instead of loading many papers for one column.
  async function runColumnFetchPerPaper({ run, uniqueIds, columns, searchTerm, delayMs, skipStored }) {
    const storedIds = skipStored ? new Set(await SciSpaceDB.getStoredColumnCellIds()) : new Set();
    const keys = columns.map(column => column.key);
    const pending = uniqueIds.map(uniqueId => ({
      uid: uniqueId,
      keys: keys.filter(key => !storedIds.has(SciSpaceDB.columnCellId(uniqueId, key)))
    }));
    const totalCells = pending.reduce((sum, paper) => sum + paper.keys.length, 0);
    const skippedCells = uniqueIds.length * keys.length - totalCells;

    if (!totalCells) {
      $("#columnStatus").textContent = "Nothing to fetch.";
      $("#columnDetail").textContent = `${skippedCells} selected cells are already stored for this run.`;
      return showToast("All selected cells are already stored for this run.");
    }

    stopRequested = false;
    setTaskRunning(true);

    let requestCount = 0;
    let singleRequests = 0;
    let savedCells = 0;
    let unresolved = 0;
    let consecutiveErrors = 0;

    const progress = () => {
      const resolved = savedCells + unresolved;
      const percent = Math.round((resolved / totalCells) * 100);
      $("#columnProgress").value = percent;
      $("#columnProgressText").textContent = `${percent}%`;
    };

    $("#columnProgress").value = 0;
    $("#columnProgressText").textContent = "0%";
    $("#columnStatus").textContent = `Preparing ${columns.length} columns for ${uniqueIds.length} papers…`;
    $("#columnDetail").textContent = `Run: ${shortQuery(run.query, 48)} · per-paper, one key per request.`;
    progress();

    async function pacedRequest(payload) {
      if (requestCount > 0) await sleep(delayMs);
      if (stopRequested) throw new Error("Stopped by user.");
      requestCount += 1;
      return callSciSpaceApi(COLUMN_DATA_ENDPOINT, payload);
    }

    async function saveCells(uniqueId, cells) {
      const rows = [...cells].map(([key, entry]) => ({ uniqueId, key, searchTerm, result: entry }));
      const saved = await SciSpaceDB.saveColumnResults(rows);
      savedCells += saved;
      return saved;
    }

    try {
      let paperIndex = 0;
      outer: for (const paper of pending) {
        paperIndex += 1;
        if (!paper.keys.length) continue;
        if (stopRequested) break;

        const remaining = [...paper.keys];
        $("#columnStatus").textContent = `Paper ${paperIndex} of ${uniqueIds.length}`;
        $("#columnDetail").textContent = `${remaining.length} column${remaining.length === 1 ? "" : "s"} to fetch for ${paper.uid}.`;

        // `key` is always one single column-name string per request: SciSpace
        // answers array/multi-key payloads with 404 and "Something went wrong".
        for (const key of remaining) {
          if (stopRequested) break outer;
          singleRequests += 1;
          try {
            const response = await pacedRequest({ key, unique_ids: [paper.uid], ...columnRequestBase(searchTerm) });
            consecutiveErrors = 0;
            const cells = SciSpaceDB.extractColumnCells(response, paper.uid, [key]);
            if (cells.has(key)) {
              await saveCells(paper.uid, cells);
            } else {
              unresolved += 1;
            }
          } catch (error) {
            if (stopRequested || /cancelled/i.test(error.message)) break outer;
            unresolved += 1;
            consecutiveErrors += 1;
            if (consecutiveErrors >= 5) throw error;
          }
          progress();
        }
      }

      const skippedNote = skippedCells ? ` · ${skippedCells} already stored` : "";

      if (stopRequested) {
        $("#columnStatus").textContent = "Column retrieval stopped by user.";
        $("#columnDetail").textContent = `${savedCells} of ${totalCells} cells saved · ${singleRequests} requests${skippedNote}.`;
        showToast("Column retrieval stopped. Completed cells have been saved.");
      } else {
        $("#columnStatus").textContent = "Column retrieval completed.";
        $("#columnProgress").value = 100;
        $("#columnProgressText").textContent = "100%";
        $("#columnDetail").textContent = `${savedCells} of ${totalCells} cells saved · ${unresolved} unresolved · ${singleRequests} requests${skippedNote}.`;
        showToast(`Column retrieval complete: ${savedCells} cells saved, ${unresolved} unresolved.`);
      }
    } catch (error) {
      $("#columnStatus").textContent = stopRequested ? "Column retrieval stopped." : "Column retrieval failed.";
      $("#columnDetail").textContent = `${error.message} · ${savedCells} of ${totalCells} cells saved so far.`;
      if (!stopRequested) showToast(error.message, true);
    } finally {
      setTaskRunning(false);
      await refreshDatabase();
    }
  }

  // Column-major strategy (previous behaviour): one column key for a batch of
  // paper IDs through /bulk-data, with individual retries for missing papers.
  async function runColumnFetchPerColumn({ run, uniqueIds, columns, searchTerm, batchSize, delayMs, skipStored }) {
    const storedIds = skipStored ? new Set(await SciSpaceDB.getStoredColumnCellIds()) : new Set();
    const plan = columns.map(column => ({
      column,
      ids: uniqueIds.filter(uniqueId => !storedIds.has(SciSpaceDB.columnCellId(uniqueId, column.key)))
    }));
    const totalCells = plan.reduce((sum, entry) => sum + entry.ids.length, 0);
    const skippedCells = uniqueIds.length * columns.length - totalCells;

    if (!totalCells) {
      $("#columnStatus").textContent = "Nothing to fetch.";
      $("#columnDetail").textContent = `${skippedCells} selected cells are already stored for this run.`;
      return showToast("All selected cells are already stored for this run.");
    }

    stopRequested = false;
    setTaskRunning(true);

    const totalSteps = plan.reduce((sum, entry) => sum + Math.ceil(entry.ids.length / batchSize), 0);
    let completedSteps = 0;
    let requestCount = 0;
    let savedCells = 0;
    let unresolved = 0;
    let fallbackAttempts = 0;

    const progress = () => {
      const resolved = savedCells + unresolved;
      const percent = Math.round((resolved / totalCells) * 100);
      $("#columnProgress").value = percent;
      $("#columnProgressText").textContent = `${percent}%`;
    };

    $("#columnProgress").value = 0;
    $("#columnProgressText").textContent = "0%";
    $("#columnStatus").textContent = `Preparing ${columns.length} columns for ${uniqueIds.length} papers…`;
    $("#columnDetail").textContent = `Run: ${shortQuery(run.query, 48)} · bulk per column.`;
    progress();

    async function pacedRequest(endpoint, payload) {
      if (requestCount > 0) await sleep(delayMs);
      if (stopRequested) throw new Error("Stopped by user.");
      requestCount += 1;
      return callSciSpaceApi(endpoint, payload);
    }

    try {
      outer: for (const entry of plan) {
        const { column, ids } = entry;
        for (let offset = 0; offset < ids.length; offset += batchSize) {
          if (stopRequested) break outer;
          const chunk = ids.slice(offset, offset + batchSize);
          $("#columnStatus").textContent = `Fetching ${column.display_name}…`;
          $("#columnDetail").textContent = `Bulk request ${completedSteps + 1} of ${totalSteps}; ${chunk.length} paper IDs.`;

          const bulkResponse = await pacedRequest(BULK_COLUMNS_ENDPOINT, {
            key: column.key,
            search_term: searchTerm,
            language: $("#searchLanguage").value || "en",
            column_type: "GENERIC_COLUMN",
            entity_type: "PAPER",
            model_variant: "V1",
            unique_ids: chunk
          });

          const resolvedInChunk = new Set();
          const missingIds = [];
          for (const uniqueId of chunk) {
            const singleEntry = extractColumnEntry(bulkResponse, uniqueId, column.key);
            if (singleEntry) {
              await SciSpaceDB.saveColumnResult(column.key, searchTerm, uniqueId, singleEntry);
              savedCells += 1;
              resolvedInChunk.add(uniqueId);
            } else {
              missingIds.push(uniqueId);
            }
          }

          const notFoundIds = Array.isArray(bulkResponse?.not_found) ? bulkResponse.not_found : [];
          const fallbackIds = [...new Set([...notFoundIds, ...missingIds])]
            .filter(uniqueId => chunk.includes(uniqueId) && !resolvedInChunk.has(uniqueId));

          for (const uniqueId of fallbackIds) {
            if (stopRequested) break outer;
            fallbackAttempts += 1;
            $("#columnDetail").textContent = `${column.display_name}: retrying missing paper ${fallbackAttempts} one by one…`;
            const singleResponse = await pacedRequest(COLUMN_DATA_ENDPOINT, {
              key: column.key,
              unique_ids: [uniqueId],
              ...columnRequestBase(searchTerm)
            });
            const singleEntry = extractColumnEntry(singleResponse, uniqueId, column.key);
            if (singleEntry) {
              await SciSpaceDB.saveColumnResult(column.key, searchTerm, uniqueId, singleEntry);
              savedCells += 1;
            } else {
              unresolved += 1;
            }
            progress();
          }

          completedSteps += 1;
          progress();
        }
      }

      const skippedNote = skippedCells ? ` · ${skippedCells} already stored` : "";
      if (stopRequested) {
        $("#columnStatus").textContent = "Column retrieval stopped by user.";
        $("#columnDetail").textContent = `${savedCells} of ${totalCells} cells saved · ${fallbackAttempts} individual retries${skippedNote}.`;
        showToast("Column retrieval stopped. Completed values have been saved.");
      } else {
        $("#columnStatus").textContent = "Column retrieval completed.";
        $("#columnProgress").value = 100;
        $("#columnProgressText").textContent = "100%";
        $("#columnDetail").textContent = `${savedCells} of ${totalCells} cells saved · ${fallbackAttempts} individual retries · ${unresolved} unresolved${skippedNote}.`;
        showToast(`Column retrieval complete: ${savedCells} cells saved; ${unresolved} unresolved.`);
      }
    } catch (error) {
      $("#columnStatus").textContent = stopRequested ? "Column retrieval stopped." : "Column retrieval failed.";
      $("#columnDetail").textContent = `${error.message} · ${savedCells} of ${totalCells} cells saved so far.`;
      if (!stopRequested) showToast(error.message, true);
    } finally {
      setTaskRunning(false);
      await refreshDatabase();
    }
  }

  // ---------------------------------------------------------------------------
  // Core columns queue
  // ---------------------------------------------------------------------------

  function coreQueueCells(item) {
    return item.papers.reduce((sum, paper) => sum + paper.keys.length, 0);
  }

  function renderCoreQueue() {
    const list = $("#coreQueueList");
    const summary = $("#coreQueueSummary");
    const totalCells = coreQueue.reduce((sum, item) => sum + coreQueueCells(item), 0);
    const stats = { pending: 0, running: 0, done: 0, failed: 0 };
    coreQueue.forEach(item => { stats[item.status] = (stats[item.status] || 0) + 1; });

    if (!coreQueue.length) {
      summary.textContent = "Queue empty. Scan the saved runs to find missing core columns.";
      list.innerHTML = "";
    } else {
      summary.textContent = `${coreQueue.length} run(s) queued · ${totalCells} missing cell(s) · ${stats.done} done · ${stats.pending + stats.running} waiting · ${stats.failed} interrupted`;
      list.innerHTML = coreQueue.map(item => `
        <li class="queue-item queue-${escapeHtml(item.status)}">
          <div class="run-query" title="${escapeHtml(item.query)}">${escapeHtml(item.query)}</div>
          <div class="run-meta">
            <span>${escapeHtml(item.status)} · ${item.cells} cell(s)${item.unresolved ? ` · ${item.unresolved} unresolved` : ""}</span>
            <span>${item.saved ? `${item.saved} saved · ` : ""}${item.error ? escapeHtml(item.error) : ""}</span>
          </div>
        </li>
      `).join("");
    }
    $("#runCoreQueue").disabled = taskRunning || coreQueueRunning || !coreQueueHasPending();
  }

  // Scan every saved search run against the request_search_term index on
  // columnData: a run is queued when any of its papers still lacks one of the
  // first four generic columns for that run's question.
  async function scanCoreQueue() {
    if (taskRunning || coreQueueRunning) return;
    $("#scanCoreQueue").disabled = true;
    $("#queueStatus").textContent = "Scanning search runs against columnData…";
    $("#queueDetail").textContent = "Looking up stored cells through the request_search_term index.";

    try {
      const runs = await loadRuns();
      const cellsByTerm = new Map();
      const queue = [];

      for (const run of runs) {
        const searchTerm = String(run.query || "").trim();
        if (!searchTerm) continue;

        let stored = cellsByTerm.get(searchTerm);
        if (!stored) {
          const rows = await SciSpaceDB.getColumnCellsByRequestTerm(searchTerm);
          stored = new Set(
            rows
              .filter(row => CORE_COLUMN_KEYS.includes(row.key))
              .map(row => `${row.unique_id}\u0000${row.key}`)
          );
          cellsByTerm.set(searchTerm, stored);
        }

        const ids = await SciSpaceDB.getUniqueIdsForRun(run.id);
        const papers = [];
        for (const uniqueId of ids) {
          const keys = CORE_COLUMN_KEYS.filter(key => !stored.has(`${uniqueId}\u0000${key}`));
          if (keys.length) papers.push({ uid: uniqueId, keys });
        }
        if (!papers.length) continue;

        const entry = {
          runId: run.id,
          query: run.query,
          searchTerm,
          papers,
          cells: 0,
          saved: 0,
          unresolved: 0,
          status: "pending",
          error: ""
        };
        entry.cells = coreQueueCells(entry);
        queue.push(entry);
      }

      coreQueue = queue;
      const totalCells = queue.reduce((sum, item) => sum + item.cells, 0);
      $("#queueProgress").max = Math.max(totalCells, 1);
      $("#queueProgress").value = 0;
      $("#queueProgressText").textContent = `0 / ${totalCells}`;
      $("#queueStatus").textContent = queue.length
        ? `Queued ${queue.length} run(s) for ${totalCells} missing core cell(s).`
        : "All search runs already have the core columns stored.";
      $("#queueDetail").textContent = queue.length
        ? "Press Run queue. A busy response (429/5xx/no response) waits 1 minute; 401/403 or another 4xx terminates the queue."
        : "";
      renderCoreQueue();
    } catch (error) {
      $("#queueStatus").textContent = "Scan failed.";
      $("#queueDetail").textContent = error.message;
      showToast(`Scan failed: ${error.message}`, true);
    } finally {
      $("#scanCoreQueue").disabled = taskRunning || coreQueueRunning;
    }
  }

  function isBusyStatus(status) {
    return status === null || status === undefined || status === 408 || status === 429 || status >= 500;
  }

  async function sleepWhileRunning(ms, chunk = 1000) {
    let remaining = ms;
    while (remaining > 0) {
      if (stopRequested) return false;
      const step = Math.min(chunk, remaining);
      await sleep(step);
      remaining -= step;
    }
    return !stopRequested;
  }

  // Column request for the core queue: busy responses (429, 5xx, no response)
  // wait one minute and retry; any other error bubbles up so the caller can
  // terminate the queue on 4xx.
  async function coreColumnRequest(payload, delayMs) {
    for (;;) {
      if (stopRequested) throw new QueueStopError();
      if (coreRequestCount > 0) await sleep(delayMs);
      coreRequestCount += 1;
      try {
        return await callSciSpaceApi(COLUMN_DATA_ENDPOINT, payload);
      } catch (error) {
        if (stopRequested || /cancelled/i.test(error.message)) throw new QueueStopError();
        const status = Number.isInteger(error.status) ? error.status : null;
        if (!isBusyStatus(status)) throw error;
        const label = status === null ? "no response" : `HTTP ${status}`;
        $("#queueStatus").textContent = `SciSpace busy (${label}) — waiting 1 minute before retrying…`;
        $("#queueDetail").textContent = "Press Stop to cancel; the queue retries automatically after the wait.";
        const continued = await sleepWhileRunning(CORE_BUSY_WAIT_MS);
        if (!continued) throw new QueueStopError();
        $("#queueStatus").textContent = "Resuming after the 1 minute wait…";
      }
    }
  }

  async function saveCoreCells(entry, paper, cells) {
    const rows = [...cells].map(([key, value]) => ({ uniqueId: paper.uid, key, searchTerm: entry.searchTerm, result: value }));
    const saved = await SciSpaceDB.saveColumnResults(rows);
    entry.saved += saved;
    paper.keys = paper.keys.filter(key => !cells.has(key));
    entry.cells = coreQueueCells(entry);
    return saved;
  }

  async function runCoreQueue() {
    if (taskRunning || coreQueueRunning) return;
    const pendingEntries = coreQueue.filter(item => item.status === "pending");
    if (!pendingEntries.length) return showToast("Nothing queued. Scan the saved runs first.", true);

    try {
      await getActiveSciSpaceTab();
    } catch (error) {
      setBadge("SciSpace tab required", "error");
      return showToast(error.message, true);
    }

    const delayMs = safeDelay($("#columnDelay"));
    stopRequested = false;
    coreQueueRunning = true;
    coreRequestCount = 0;
    setTaskRunning(true);

    const totalCells = pendingEntries.reduce((sum, item) => sum + item.cells, 0);
    let resolvedCells = 0;
    let currentEntry = null;
    let failure = null;
    let stopped = false;

    const progress = () => {
      $("#queueProgress").value = Math.min(resolvedCells, Math.max(totalCells, 1));
      $("#queueProgressText").textContent = `${resolvedCells} / ${totalCells}`;
    };

    $("#queueProgress").max = Math.max(totalCells, 1);
    $("#queueProgress").value = 0;
    $("#queueProgressText").textContent = `0 / ${totalCells}`;
    renderCoreQueue();

    try {
      for (const entry of pendingEntries) {
        if (stopRequested) break;
        currentEntry = entry;
        entry.status = "running";
        entry.error = "";
        renderCoreQueue();
        $("#queueStatus").textContent = `Core columns: ${shortQuery(entry.query, 48)}`;
        $("#queueDetail").textContent = `${entry.papers.length} paper(s) · ${entry.cells} missing cell(s)`;

        for (const paper of entry.papers) {
          if (stopRequested) throw new QueueStopError();
          if (!paper.keys.length) continue;
          $("#queueDetail").textContent = `${paper.uid} · ${paper.keys.length} column(s) missing`;

          // One column per request: `key` must be a single column-name string.
          for (const key of [...paper.keys]) {
            if (stopRequested) throw new QueueStopError();
            const response = await coreColumnRequest(
              { key, unique_ids: [paper.uid], ...columnRequestBase(entry.searchTerm) },
              delayMs
            );
            const cells = SciSpaceDB.extractColumnCells(response, paper.uid, [key]);
            if (cells.has(key)) {
              resolvedCells += await saveCoreCells(entry, paper, cells);
            } else {
              entry.unresolved += 1;
              paper.keys = paper.keys.filter(item => item !== key);
              entry.cells = coreQueueCells(entry);
            }
            progress();
          }
        }

        entry.status = "done";
        entry.error = entry.unresolved ? `${entry.unresolved} cell(s) returned no value` : "";
        renderCoreQueue();
      }
    } catch (error) {
      if (error instanceof QueueStopError || stopRequested) stopped = true;
      else failure = error;
    }

    if (currentEntry && currentEntry.status === "running") {
      currentEntry.status = "pending";
      currentEntry.error = failure ? failure.message : "";
    }
    coreQueueRunning = false;
    setTaskRunning(false);

    if (failure) {
      const status = Number.isInteger(failure.status) ? failure.status : null;
      const codeText = status ? `HTTP ${status}` : "API error";
      $("#queueStatus").textContent = `Queue terminated (${codeText}).`;
      $("#queueDetail").textContent = `${failure.message} · ${resolvedCells} of ${totalCells} cells saved. Fix the SciSpace session, then press Run queue to resume.`;
      showToast(`Queue terminated: ${failure.message}`, true);
    } else if (stopped) {
      $("#queueStatus").textContent = "Core queue stopped by user.";
      $("#queueDetail").textContent = `${resolvedCells} of ${totalCells} cells saved. Remaining entries stay queued.`;
      showToast("Core queue stopped. Saved cells are stored.");
    } else {
      $("#queueStatus").textContent = `Queue complete: ${pendingEntries.length} run(s).`;
      $("#queueDetail").textContent = `${resolvedCells} of ${totalCells} cells saved.`;
      showToast(`Core queue complete: ${resolvedCells} cells saved.`);
    }

    renderCoreQueue();
    await refreshDatabase();
  }

  // ---------------------------------------------------------------------------
  // Global insight (top 5 papers per run)
  // ---------------------------------------------------------------------------

  function insightCitationUrl(citation) {
    const slug = citation?.full_slug;
    if (typeof slug === "string" && /^[A-Za-z0-9._-]+$/.test(slug)) return `https://scispace.com/papers/${slug}`;
    return null;
  }

  function formatInsightText(text, citations) {
    const escaped = escapeHtml(text ?? "");
    return escaped.replace(/\[\^(\d+)\]/g, (match, number) => {
      const url = insightCitationUrl(citations?.[number]);
      return url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${match}</a>` : match;
    });
  }

  function applyInsightRunSelection() {
    const run = runsCache.find(item => item.id === $("#insightRunSelect").value) || null;
    $("#insightQuery").value = run?.query ?? "";
    const blockSelect = $("#insightBlockSelect");
    if (!blockSelect) return;
    const paperCount = run
      ? (Array.isArray(run.unique_ids) && run.unique_ids.length ? run.unique_ids.length : Number(run.paper_count || 0))
      : 0;
    for (const option of blockSelect.options) {
      option.disabled = !run || Number(option.value || 0) >= paperCount;
    }
    if (blockSelect.selectedOptions?.[0]?.disabled) blockSelect.value = "0";
    renderInsightList(insightListState.rows, insightListState.paperById);
  }

  // Finds where a stored five-paper block sits in its run so cards can say
  // "Papers 6–10" instead of just "5 paper(s)".
  function insightBlockStart(record) {
    if (Number.isInteger(record?.block_start) && record.block_start >= 0) return record.block_start;
    const ids = Array.isArray(record?.paper_unique_ids) ? record.paper_unique_ids : [];
    const run = runsCache.find(item => item.id === record?.run_id) || null;
    const runIds = Array.isArray(run?.unique_ids) ? run.unique_ids : [];
    if (!ids.length || runIds.length < ids.length) return null;
    const limit = Math.min(20, runIds.length - ids.length + 1);
    for (let start = 0; start < limit; start += 1) {
      if (ids.every((id, offset) => runIds[start + offset] === id)) return start;
    }
    return null;
  }

  function insightBlockLabel(record) {
    const ids = Array.isArray(record?.paper_unique_ids) ? record.paper_unique_ids : [];
    const start = insightBlockStart(record);
    if (start === null) return ids.length ? `${ids.length} paper(s)` : "No papers";
    return `Papers ${start + 1}–${start + ids.length}`;
  }

  function insightZoteroLabel(record) {
    if (!record?.note_key) return "Not synced to a Zotero note yet.";
    const library = zoteroLibrariesCache.find(item => String(item.id) === String(record.note_library_id)) ||
      zoteroLibrariesCache.find(item => String(item.group_id) === String(record.note_library_id)) || null;
    const group = library
      ? zoteroLibraryRef(library)
      : (record.note_library_id ? `Library ${record.note_library_id}` : "Library unknown");
    const linked = Array.isArray(record.linked_item_keys) ? record.linked_item_keys : [];
    const keys = linked.length ? ` · item key(s) ${linked.join(", ")}` : "";
    return `Zotero synced: ${group} · note key ${record.note_key}${linked.length ? ` · ${linked.length} linked paper(s)` : ""}${keys}.`;
  }

  function insightBlockStarts(runIds) {
    const list = Array.isArray(runIds) ? runIds : [];
    const limit = Math.min(20, list.length);
    const starts = [];
    for (let start = 0; start < limit; start += 5) starts.push(start);
    return starts;
  }

  function renderInsightRunOptions(runs) {
    const select = $("#insightRunSelect");
    if (!runs.length) {
      select.innerHTML = '<option value="">No search run yet — collect a query first</option>';
      select.disabled = true;
      applyInsightRunSelection();
      return;
    }
    select.disabled = false;
    const previous = select.value;
    select.innerHTML = runs.map(run => `
      <option value="${escapeHtml(run.id)}">${escapeHtml(shortQuery(run.query))} · ${Number(run.paper_count || 0)} papers</option>
    `).join("");
    select.value = runs.some(run => run.id === previous) ? previous : runs[0].id;
    applyInsightRunSelection();
  }

  function renderInsightList(insights, paperById) {
    const container = $("#insightList");
    if (!container) return;
    const selectedRunId = $("#insightRunSelect")?.value || "";
    if (!selectedRunId) {
      container.innerHTML = '<p class="muted small">Select a search run to see its stored global insights.</p>';
      return;
    }
    const visible = insights.filter(record => String(record.run_id) === selectedRunId);
    if (!visible.length) {
      container.innerHTML = '<p class="muted small">No global insight stored for this query yet.</p>';
      return;
    }
    const sorted = [...visible].sort((a, b) => {
      if (String(a.run_id) === String(b.run_id)) {
        const startA = insightBlockStart(a);
        const startB = insightBlockStart(b);
        if (startA !== null && startB !== null && startA !== startB) return startA - startB;
      }
      return String(b.fetched_at || "").localeCompare(String(a.fetched_at || ""));
    });
    container.innerHTML = sorted.map(record => {
      const citations = record.citations && typeof record.citations === "object" ? record.citations : {};
      const numbers = Object.keys(citations).sort((a, b) => Number(a) - Number(b));
      const citationLines = numbers.map(number => {
        const citation = citations[number] || {};
        const paper = citation.unique_id ? paperById.get(citation.unique_id) : null;
        const title = paper?.title || citation.full_slug || citation.unique_id || "unknown paper";
        const candidateUrl = insightCitationUrl(citation) || paper?.scispace_url || null;
        const safeUrl = typeof candidateUrl === "string" && /^https:\/\/scispace\.com\//.test(candidateUrl) ? candidateUrl : null;
        const label = `[^${number}] ${title}`;
        const linked = safeUrl
          ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`
          : escapeHtml(label);
        return `<span>${linked}${citation.unique_id ? ` · <code>${escapeHtml(citation.unique_id)}</code>` : ""}</span>`;
      }).join("");
      const block = insightBlockLabel(record);
      const sync = insightZoteroLabel(record);
      return `
        <article class="insight-card">
          <div class="run-query" title="${escapeHtml(record.query)}"><h1>${escapeHtml(record.query)}</h1></div>
          <div class="run-meta">
            <span>${escapeHtml(block)} · ${Array.isArray(record.paper_unique_ids) ? record.paper_unique_ids.length : 0} paper(s) requested · ${numbers.length} citation(s)</span>
            <span>${escapeHtml(formatDate(record.fetched_at))}</span>
          </div>
          <div class="insight-text">${formatInsightText(record.global_insight, citations)}</div>
          ${citationLines ? `<div class="insight-citations">${citationLines}</div>` : ""}
          <p class="muted small">${escapeHtml(sync)}</p>
        </article>
      `;
    }).join("");
  }

  async function refreshInsightPanel() {
    try {
      const [legacyInsights, batches, runs, libraries] = await Promise.all([
        SciSpaceDB.getAllFromStore("globalInsights"),
        SciSpaceDB.getGlobalInsightBatches(),
        loadRuns(),
        SciSpaceDB.getZoteroLibraries()
      ]);
      zoteroLibrariesCache = Array.isArray(libraries) ? libraries : [];
      renderInsightRunOptions(runs);

      // A block can exist in the legacy globalInsights store (papers 1–5) and
      // in globalInsightBatches (all blocks). Keep one card per block, with
      // the batch version preferred because it carries Zotero note details.
      const mergedByBlock = new Map();
      for (const row of legacyInsights) {
        const key = `${row.run_id}|${JSON.stringify(Array.isArray(row.paper_unique_ids) ? row.paper_unique_ids : [])}`;
        mergedByBlock.set(key, { ...row, block_start: Number.isInteger(row.block_start) ? row.block_start : insightBlockStart(row) });
      }
      for (const batch of batches) {
        const key = `${batch.run_id}|${JSON.stringify(Array.isArray(batch.paper_unique_ids) ? batch.paper_unique_ids : [])}`;
        mergedByBlock.set(key, { ...batch, block_start: Number.isInteger(batch.block_start) ? batch.block_start : insightBlockStart(batch) });
      }
      const insights = [...mergedByBlock.values()];
      const citedIds = new Set();
      insights.forEach(row => {
        Object.values(row?.citations || {}).forEach(citation => {
          if (citation?.unique_id) citedIds.add(citation.unique_id);
        });
      });
      const papers = await SciSpaceDB.getPapersByIds([...citedIds]);
      const paperById = new Map(papers.map(paper => [paper.unique_id, paper]));
      insightListState = { rows: insights, paperById };
      renderInsightList(insights, paperById);
      if (!insightRunning) {
        const hasRuns = runs.some(run => Array.isArray(run.unique_ids) && run.unique_ids.length);
        $("#fetchInsight").disabled = taskRunning || !hasRuns;
        $("#fetchInsightBlocks").disabled = taskRunning || !hasRuns;
        $("#fetchMissingInsights").disabled = taskRunning || !hasRuns;
      }
    } catch (error) {
      $("#insightList").innerHTML = `<p class="muted small">Could not load global insights: ${escapeHtml(error.message)}</p>`;
    }
  }

  // Busy responses (429, 5xx, no response) wait one minute and retry; any
  // other error bubbles up so 4xx responses stop the batch.
  async function insightPacedRequest(payload, delayMs, counter, statusEl = $("#insightStatus"), detailEl = $("#insightDetail")) {
    for (;;) {
      if (stopRequested) throw new QueueStopError();
      if (counter.value > 0) await sleep(delayMs);
      counter.value += 1;
      try {
        return await callSciSpaceApi(GLOBAL_INSIGHTS_ENDPOINT, payload);
      } catch (error) {
        if (stopRequested || /cancelled/i.test(error.message)) throw new QueueStopError();
        const status = Number.isInteger(error.status) ? error.status : null;
        if (!isBusyStatus(status)) throw error;
        const label = status === null ? "no response" : `HTTP ${status}`;
        if (statusEl) statusEl.textContent = `SciSpace busy (${label}) — waiting 1 minute before retrying…`;
        if (detailEl) detailEl.textContent = "Press Stop to cancel; the request retries automatically after the wait.";
        const continued = await sleepWhileRunning(CORE_BUSY_WAIT_MS);
        if (!continued) throw new QueueStopError();
        if (statusEl) statusEl.textContent = "Resuming after the 1 minute wait…";
      }
    }
  }

  async function fetchGlobalInsightForRun(run, delayMs, counter, start = 0) {
    const blockStart = Number.isInteger(start) && start > 0 ? start : 0;
    const runIds = Array.isArray(run.unique_ids) && run.unique_ids.length
      ? run.unique_ids
      : await SciSpaceDB.getUniqueIdsForRun(run.id);
    const ids = runIds.slice(blockStart, blockStart + 5);
    if (!ids.length) throw new Error("This paper block has no papers; choose a block inside the first 20 papers of the run.");
    const blockLabel = `Papers ${blockStart + 1}–${blockStart + ids.length}`;

    const papers = await SciSpaceDB.getPapersByIds(ids);
    const slugById = new Map(papers.map(paper => [paper.unique_id, paper.full_slug || null]));
    const entityFullSlugs = ids.map(uniqueId => slugById.get(uniqueId)).filter(Boolean);
    if (!entityFullSlugs.length) {
      throw new Error(`None of the papers in ${blockLabel.toLowerCase()} has a full_slug; re-run the search to store paper slugs.`);
    }

    const payload = {
      search_term: String(run.query || "").trim(),
      entity_full_slugs: entityFullSlugs,
      language: run.language || "en",
      entity_type: "PAPER",
      model_variant: run.model_variant || "V1",
      settings: { citation_style: "apa", answer_format: "bulleted" }
    };

    $("#insightDetail").textContent = `${blockLabel}: ${entityFullSlugs.join(", ")}`;
    const response = await insightPacedRequest(payload, delayMs, counter);
    const record = SciSpaceDB.buildGlobalInsightRecord(run, { ids, entity_full_slugs: entityFullSlugs, response });
    if (!record.global_insight) throw new Error("SciSpace returned no global_insight text.");

    const now = new Date().toISOString();
    const batchId = SciSpaceDB.globalInsightBatchId(run.id, ids);
    const previous = await SciSpaceDB.getGlobalInsightBatch(batchId);
    await SciSpaceDB.saveGlobalInsightBatch({
      ...record,
      id: batchId,
      block_start: blockStart,
      created_at: previous?.created_at || now,
      updated_at: now,
      note_key: previous?.note_key ?? null,
      note_version: previous?.note_version ?? null,
      note_library_id: previous?.note_library_id ?? null,
      linked_item_keys: Array.isArray(previous?.linked_item_keys) ? [...previous.linked_item_keys] : [],
      note_updated_at: previous?.note_updated_at ?? null,
      note_error: null
    });
    // Keep the original globalInsights record for papers 1–5 so existing
    // data, backup readers and "missing runs" detection stay compatible.
    if (blockStart === 0) await SciSpaceDB.saveGlobalInsight(record);
    return record;
  }

  async function fetchInsightSelected() {
    if (taskRunning) return;
    const runId = $("#insightRunSelect").value;
    const run = runsCache.find(item => item.id === runId) || (runId ? await SciSpaceDB.getSearchRun(runId) : null);
    if (!run) return showToast("Select a search run first.", true);

    const blockStart = Number.parseInt($("#insightBlockSelect")?.value || "0", 10) || 0;
    const runIds = Array.isArray(run.unique_ids) && run.unique_ids.length
      ? run.unique_ids
      : await SciSpaceDB.getUniqueIdsForRun(run.id);
    if (blockStart >= runIds.length) {
      return showToast(`This run has only ${runIds.length} paper(s); choose a smaller paper block.`, true);
    }

    try {
      await getActiveSciSpaceTab();
    } catch (error) {
      setBadge("SciSpace tab required", "error");
      return showToast(error.message, true);
    }

    const delayMs = safeDelay($("#insightDelay"));
    stopRequested = false;
    insightRunning = true;
    setTaskRunning(true);

    const blockEnd = Math.min(blockStart + 5, runIds.length);
    $("#insightProgress").max = 1;
    $("#insightProgress").value = 0;
    $("#insightProgressText").textContent = "0 / 1";
    $("#insightStatus").textContent = `Global insight: ${shortQuery(run.query, 48)}`;
    $("#insightDetail").textContent = `Summarising papers ${blockStart + 1}–${blockEnd} of this run.`;

    try {
      const record = await fetchGlobalInsightForRun(run, delayMs, { value: 0 }, blockStart);
      $("#insightProgress").value = 1;
      $("#insightProgressText").textContent = "1 / 1";
      $("#insightStatus").textContent = "Global insight saved.";
      $("#insightDetail").textContent = `${Object.keys(record.citations || {}).length} citation(s) recorded for papers ${blockStart + 1}–${blockEnd}.`;
      showToast("Global insight saved to IndexedDB.");
    } catch (error) {
      if (error instanceof QueueStopError || stopRequested) {
        $("#insightStatus").textContent = "Global insight fetch stopped.";
      } else {
        $("#insightStatus").textContent = "Global insight failed.";
        $("#insightDetail").textContent = error.message;
        showToast(error.message, true);
      }
    } finally {
      insightRunning = false;
      setTaskRunning(false);
      await refreshDatabase();
    }
  }

  async function fetchAllInsightBlocks() {
    if (taskRunning) return;
    const runId = $("#insightRunSelect").value;
    const run = runsCache.find(item => item.id === runId) || (runId ? await SciSpaceDB.getSearchRun(runId) : null);
    if (!run) return showToast("Select a search run first.", true);

    const runIds = Array.isArray(run.unique_ids) && run.unique_ids.length
      ? run.unique_ids
      : await SciSpaceDB.getUniqueIdsForRun(run.id);
    const starts = insightBlockStarts(runIds);
    if (!starts.length) return showToast("This run has no papers yet; collect its search results first.", true);

    try {
      await getActiveSciSpaceTab();
    } catch (error) {
      setBadge("SciSpace tab required", "error");
      return showToast(error.message, true);
    }

    const delayMs = safeDelay($("#insightDelay"));
    stopRequested = false;
    insightRunning = true;
    setTaskRunning(true);
    const counter = { value: 0 };
    let done = 0;
    let failure = null;
    let stopped = false;

    $("#insightProgress").max = starts.length;
    $("#insightProgress").value = 0;
    $("#insightProgressText").textContent = `0 / ${starts.length}`;
    $("#insightStatus").textContent = `Global insight blocks: ${shortQuery(run.query, 48)}`;

    try {
      for (const start of starts) {
        if (stopRequested) { stopped = true; break; }
        const end = Math.min(start + 5, runIds.length);
        $("#insightStatus").textContent = `Global insight block ${done + 1} / ${starts.length}: papers ${start + 1}–${end}`;
        $("#insightDetail").textContent = `Summarising papers ${start + 1}–${end} with SciSpace.`;
        await fetchGlobalInsightForRun(run, delayMs, counter, start);
        done += 1;
        $("#insightProgress").value = done;
        $("#insightProgressText").textContent = `${done} / ${starts.length}`;
      }
    } catch (error) {
      if (error instanceof QueueStopError || stopRequested) stopped = true;
      else failure = error;
    }

    insightRunning = false;
    setTaskRunning(false);

    if (failure) {
      const status = Number.isInteger(failure.status) ? failure.status : null;
      $("#insightStatus").textContent = `Global insight blocks terminated${status ? ` (HTTP ${status})` : ""}.`;
      $("#insightDetail").textContent = `${failure.message} · ${done} of ${starts.length} block(s) saved.`;
      showToast(`Global insight failed: ${failure.message}`, true);
    } else if (stopped) {
      $("#insightStatus").textContent = "Global insight blocks stopped by user.";
      $("#insightDetail").textContent = `${done} of ${starts.length} block(s) saved.`;
    } else {
      $("#insightStatus").textContent = `Global insight saved for ${done} block(s).`;
      $("#insightDetail").textContent = "The stored cards below follow the run selected above: papers 1–5, 6–10, 11–15 and 16–20.";
      showToast(`Saved ${done} global insight block(s).`);
    }

    await refreshDatabase();
  }

  async function fetchMissingInsights() {
    if (taskRunning) return;

    const runs = await loadRuns();
    const [legacyInsights, batches] = await Promise.all([
      SciSpaceDB.getAllFromStore("globalInsights"),
      SciSpaceDB.getGlobalInsightBatches()
    ]);
    const stored = new Set();
    for (const row of [...legacyInsights, ...batches]) {
      if (!row?.run_id || !Array.isArray(row.paper_unique_ids)) continue;
      stored.add(`${String(row.run_id)}|${JSON.stringify(row.paper_unique_ids)}`);
    }

    // Every run contributes the blocks it actually has among its first 20
    // papers: 1–5, 6–10, 11–15, 16–20. Any block without a stored record is
    // queued, across all runs, in run order and block order.
    const tasks = [];
    for (const run of runs) {
      const runIds = Array.isArray(run.unique_ids) && run.unique_ids.length
        ? run.unique_ids
        : await SciSpaceDB.getUniqueIdsForRun(run.id);
      for (const start of insightBlockStarts(runIds)) {
        const ids = runIds.slice(start, start + 5);
        if (!ids.length) continue;
        if (stored.has(`${String(run.id)}|${JSON.stringify(ids)}`)) continue;
        tasks.push({ run, start, ids, totalPapers: runIds.length });
      }
    }

    if (!tasks.length) {
      $("#insightStatus").textContent = "Every saved run already has all global insights.";
      $("#insightDetail").textContent = "All stored paper blocks are present for every run.";
      return;
    }

    try {
      await getActiveSciSpaceTab();
    } catch (error) {
      setBadge("SciSpace tab required", "error");
      return showToast(error.message, true);
    }

    const delayMs = safeDelay($("#insightDelay"));
    stopRequested = false;
    insightRunning = true;
    setTaskRunning(true);
    const counter = { value: 0 };
    let done = 0;
    const savedRuns = new Set();
    let failure = null;
    let stopped = false;

    $("#insightProgress").max = tasks.length;
    $("#insightProgress").value = 0;
    $("#insightProgressText").textContent = `0 / ${tasks.length}`;
    $("#insightStatus").textContent = `Global insight: ${tasks.length} missing block(s)`;

    try {
      for (const task of tasks) {
        if (stopRequested) { stopped = true; break; }
        const { run, start, ids, totalPapers } = task;
        const end = start + ids.length;
        $("#insightStatus").textContent = `Global insight ${done + 1} / ${tasks.length}: ${shortQuery(run.query, 36)} · papers ${start + 1}–${end}`;
        $("#insightDetail").textContent = `Summarising papers ${start + 1}–${end} of ${totalPapers} papers in this run.`;
        await fetchGlobalInsightForRun(run, delayMs, counter, start);
        done += 1;
        savedRuns.add(String(run.id));
        $("#insightProgress").value = done;
        $("#insightProgressText").textContent = `${done} / ${tasks.length}`;
      }
    } catch (error) {
      if (error instanceof QueueStopError || stopRequested) {
        // Stopped by user; completed blocks stay saved.
      } else {
        failure = error;
      }
    }

    insightRunning = false;
    setTaskRunning(false);

    if (failure) {
      const status = Number.isInteger(failure.status) ? failure.status : null;
      $("#insightStatus").textContent = `Global insight batch terminated${status ? ` (HTTP ${status})` : ""}.`;
      $("#insightDetail").textContent = `${failure.message} · ${done} of ${tasks.length} block(s) saved. Fix the SciSpace session, then run again.`;
      showToast(`Global insight terminated: ${failure.message}`, true);
    } else if (stopped || stopRequested) {
      $("#insightStatus").textContent = "Global insight batch stopped by user.";
      $("#insightDetail").textContent = `${done} of ${tasks.length} block(s) saved.`;
      showToast("Global insight batch stopped.");
    } else {
      $("#insightStatus").textContent = `Global insight complete: ${done} block(s) across ${savedRuns.size} run(s) saved.`;
      $("#insightDetail").textContent = "Each record stores only global_insight and its citation map.";
      showToast(`Global insight saved: ${done} block(s) across ${savedRuns.size} run(s).`);
    }

    await refreshDatabase();
  }

  // ---------------------------------------------------------------------------
  // Zotero
  // ---------------------------------------------------------------------------

  function zoteroNumberOrNull(value) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }

  // Interruptible sleep: Stop aborts the HTTP request and breaks the wait too.
  async function zoteroSleep(ms) {
    const end = Date.now() + Math.max(0, ms);
    while (Date.now() < end) {
      if (stopRequested) throw new QueueStopError();
      await sleep(Math.min(400, end - Date.now()));
    }
    if (stopRequested) throw new QueueStopError();
  }

  async function zoteroPace(delayMs) {
    if (!delayMs) return;
    const wait = zoteroLastRequestAt + delayMs - Date.now();
    if (wait > 0) await zoteroSleep(wait);
    zoteroLastRequestAt = Date.now();
  }

  // Zotero rejects write tokens longer than 32 characters with HTTP 400, so
  // strip the UUID hyphens (36 chars) down to 32 hex characters.
  function zoteroWriteToken() {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 32);
  }

  // All Zotero traffic goes through here: API key + v3 headers, spacing between
  // requests, Retry-After/backoff on 429/503, and abort on Stop.
  async function zoteroRequest(apiKey, path, options = {}) {
    const delayMs = Number.isFinite(options.delayMs) ? options.delayMs : 0;
    const retryLimit = Number.isFinite(options.retryLimit) ? options.retryLimit : 5;
    const hasBody = options.body !== undefined;
    const rawBody = Boolean(options.rawBody);
    for (let attempt = 0; attempt < retryLimit; attempt += 1) {
      if (stopRequested) throw new QueueStopError();
      await zoteroPace(delayMs);
      if (stopRequested) throw new QueueStopError();

      const controller = new AbortController();
      zoteroAbortController = controller;
      let response;
      try {
        response = await fetch(`${ZOTERO_API_BASE}${path}`, {
          method: options.method || "GET",
          headers: {
            "Zotero-API-Key": apiKey,
            "Zotero-API-Version": "3",
            ...(hasBody ? { "Content-Type": rawBody ? "text/plain" : "application/json" } : {}),
            ...(options.headers || {})
          },
          body: hasBody ? (rawBody ? String(options.body) : JSON.stringify(options.body)) : undefined,
          signal: controller.signal
        });
      } catch (error) {
        if (error?.name === "AbortError" || stopRequested) throw new QueueStopError();
        if (attempt >= retryLimit - 1) {
          throw new Error(`Could not reach api.zotero.org: ${error?.message || String(error)}`);
        }
        $("#zoteroDetail").textContent = `Network error — retrying (${attempt + 1}/${retryLimit})…`;
        await zoteroSleep(Math.max(2000, delayMs));
        continue;
      } finally {
        if (zoteroAbortController === controller) zoteroAbortController = null;
      }

      if (response.status === 429 || response.status === 503) {
        const retryAfter = Number.parseInt(response.headers.get("Retry-After") || "", 10);
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 5 * 60 * 1000)
          : ZOTERO_DEFAULT_BACKOFF_MS;
        $("#zoteroStatus").textContent = `Zotero is busy (HTTP ${response.status}); waiting…`;
        $("#zoteroDetail").textContent = `Retrying in ${Math.ceil(waitMs / 1000)} seconds. Press Stop to cancel.`;
        await zoteroSleep(waitMs);
        continue;
      }

      // Conditional GET (If-Modified-Since-Version): nothing changed since the
      // stored library version, so there is no body to parse.
      if (response.status === 304) {
        return {
          data: [],
          status: 304,
          version: zoteroNumberOrNull(response.headers.get("Last-Modified-Version")),
          totalResults: 0,
          notModified: true
        };
      }

      const text = await response.text();
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch { data = null; }
      }

      if (!response.ok) {
        const failedDetail = data?.failed && typeof data.failed === "object"
          ? Object.values(data.failed)
              .map(entry => {
                if (!entry) return "";
                if (typeof entry === "string") return entry;
                const code = entry.code ? `HTTP ${entry.code}: ` : "";
                return `${code}${entry.message || entry.error || JSON.stringify(entry)}`;
              })
              .filter(Boolean)
              .join("; ")
          : "";
        const rawDetail = !data && text ? text.replace(/\s+/g, " ").trim().slice(0, 300) : "";
        const detail = data?.message || data?.error || failedDetail || rawDetail || `HTTP ${response.status}`;
        throw new ZoteroApiError(`Zotero API: ${detail}`, response.status, data);
      }

      return {
        data,
        status: response.status,
        version: zoteroNumberOrNull(response.headers.get("Last-Modified-Version")),
        totalResults: zoteroNumberOrNull(response.headers.get("Total-Results"))
      };
    }
    throw new Error("Zotero request retry limit reached.");
  }

  function zoteroLibraryPath(library) {
    if (library?.library_type === "user") {
      return `/users/${encodeURIComponent(String(library.user_id ?? library.id))}`;
    }
    return `/groups/${encodeURIComponent(String(library.group_id ?? library.id))}`;
  }

  function zoteroLibraryRef(library) {
    if (!library) return "Unknown library";
    if (library.library_type === "user") {
      return `${library.name} (user ${library.user_id ?? library.id})`;
    }
    return `${library.name} (group ${library.group_id ?? library.id})`;
  }

  function zoteroGroupGrant(access, groupId) {
    const groups = access?.groups;
    if (!groups || typeof groups !== "object") return null;
    const specific = groups[String(groupId)];
    const grant = specific && typeof specific === "object" ? specific : groups.all;
    if (!grant || typeof grant !== "object") return null;
    return { library: Boolean(grant.library), write: Boolean(grant.write) };
  }

  // Owner/admin always may edit; ordinary members may edit only when
  // libraryEditing allows members. When the API omits admins/members for a
  // group from the user's own group list, key write + libraryEditing decides.
  function zoteroGroupHasRoleLists(group) {
    const data = group?.data || {};
    return (Array.isArray(data.admins) && data.admins.length > 0) ||
      (Array.isArray(data.members) && data.members.length > 0);
  }

  function zoteroGroupEditability(group, userID) {
    const data = group?.data || {};
    const id = Number(userID);
    const owner = Number(data.owner);
    const admins = Array.isArray(data.admins) ? data.admins.map(Number) : [];
    const members = Array.isArray(data.members) ? data.members.map(Number) : [];
    const isOwner = Number.isFinite(owner) && owner === id;
    const isAdmin = isOwner || admins.includes(id);
    const hasRoleLists = zoteroGroupHasRoleLists(group);
    const isMember = isAdmin || members.includes(id) || !hasRoleLists;
    const editing = String(data.libraryEditing || "").toLowerCase();
    const editable = isAdmin || (isMember && (editing === "members" || editing === "any"));
    return { role: isAdmin ? (isOwner ? "owner" : "admin") : "member", editable };
  }

  function normalizeZoteroCollectionName(value) {
    return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  }

  function zoteroCreatedKey(data) {
    const result = data && typeof data === "object" ? data : {};
    const saved = result.successful?.["0"] ?? result.success?.["0"];
    if (typeof saved === "string" && saved) return saved;
    if (saved && typeof saved === "object") {
      const key = saved.key || saved.data?.key;
      if (key) return key;
    }
    const failed = result.failed?.["0"];
    if (failed) {
      const detail = failed.message || failed.error || JSON.stringify(failed);
      throw new ZoteroApiError(`Zotero rejected the collection: ${detail}`, null, result);
    }
    return null;
  }

  function zoteroWriteEntry(bucket, index) {
    if (bucket === null || bucket === undefined) return null;
    const idx = String(index);
    if (Array.isArray(bucket)) return bucket[index] ?? null;
    if (typeof bucket === "object") return bucket[idx] ?? null;
    return null;
  }

  // Parses one entry of a Zotero write response without throwing, so a single
  // rejected item cannot discard the successful items in the same batch.
  function zoteroWriteOutcome(data, index) {
    const result = data && typeof data === "object" ? data : {};
    for (const bucketName of ["successful", "success", "unchanged"]) {
      const entry = zoteroWriteEntry(result[bucketName], index);
      if (entry === null || entry === undefined) continue;
      if (typeof entry === "string") return { ok: true, key: entry, version: null, data: null };
      if (typeof entry === "object") {
        const key = entry.key || entry.data?.key || null;
        if (!key) continue;
        const version = Number.isFinite(entry.version)
          ? entry.version
          : (Number.isFinite(entry.data?.version) ? entry.data.version : null);
        return { ok: true, key, version, data: entry.data || entry };
      }
    }
    const failed = zoteroWriteEntry(result.failed, index);
    if (failed) {
      const message = typeof failed === "string"
        ? failed
        : `${failed.code ? `HTTP ${failed.code}: ` : ""}${failed.message || failed.error || JSON.stringify(failed)}`;
      return { ok: false, message };
    }
    return { ok: false, message: "Zotero returned no result for this item." };
  }

  function zoteroItemVersion(item) {
    if (Number.isFinite(item?.version)) return item.version;
    if (Number.isFinite(item?.data?.version)) return item.data.version;
    return null;
  }

  function zoteroItemCollections(item) {
    return Array.isArray(item?.data?.collections) ? [...item.data.collections] : [];
  }

  // Zotero's write quota is about 30 requests/minute; keep bulk writes slower
  // than ordinary reads even when the user sets a shorter delay.
  function zoteroWriteDelay(delayMs) {
    return Math.max(Number(delayMs) || 0, 2500);
  }

  function zoteroRelationUri(library, itemKey) {
    if (library?.library_type === "user") {
      const userId = String(library.user_id ?? library.id);
      return `http://zotero.org/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(itemKey)}`;
    }
    const groupId = String(library.group_id ?? library.id);
    return `http://zotero.org/groups/${encodeURIComponent(groupId)}/items/${encodeURIComponent(itemKey)}`;
  }

  function zoteroRelationList(relations) {
    const raw = relations && typeof relations === "object" ? relations["dc:relation"] : null;
    if (Array.isArray(raw)) return raw.filter(Boolean).map(String);
    return raw ? [String(raw)] : [];
  }

  function zoteroWithRelation(relations, uri) {
    const current = relations && typeof relations === "object" ? relations : {};
    const list = zoteroRelationList(current);
    if (list.includes(uri)) return { relations: current, changed: false };
    return {
      relations: { ...current, "dc:relation": [...list, uri] },
      changed: true
    };
  }

  function zoteroWithRelations(relations, uris) {
    let next = relations && typeof relations === "object" ? relations : {};
    let changed = false;
    for (const uri of uris) {
      const result = zoteroWithRelation(next, uri);
      next = result.relations;
      changed = changed || result.changed;
    }
    return { relations: next, changed };
  }

  function normalizeZoteroTitle(value) {
    return String(value ?? "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .replace(/\s+/g, " ");
  }

  function zoteroYear(value) {
    const match = String(value ?? "").match(/(?:19|20)\d{2}/);
    return match ? match[0] : "";
  }

  // DOI is the reliable dedup key; title + year is only a fallback for papers
  // that have no DOI, mirroring the Zotero import sample.
  function zoteroTitleKey(title, date) {
    const normalized = normalizeZoteroTitle(title);
    if (!normalized) return null;
    return `${normalized}|${zoteroYear(date)}`;
  }

  function zoteroCreatorForAuthor(author) {
    if (!author) return null;
    if (author.firstName !== undefined || author.lastName !== undefined) {
      return {
        creatorType: "author",
        firstName: String(author.firstName ?? ""),
        lastName: String(author.lastName ?? "")
      };
    }
    const name = String(author.display_name || author.name || author.fullName || "").trim();
    if (!name) return null;
    const parts = name.split(/\s+/);
    const lastName = parts.pop();
    return { creatorType: "author", firstName: parts.join(" "), lastName };
  }

  function zoteroCreatorsForPaper(paper) {
    const raw = paper?.authors_json;
    const list = Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw) ? raw : []);
    return list.map(zoteroCreatorForAuthor).filter(Boolean);
  }

  function zoteroJournalName(paper) {
    const journal = paper?.journal_json;
    if (typeof journal === "string") return journal.trim();
    if (journal && typeof journal === "object") {
      return String(journal.name || journal.title || journal.journal_name || "").trim();
    }
    return "";
  }

  // Maps a stored SciSpace paper row onto a Zotero item, following the import
  // sample: arXiv DOIs become preprints, other papers become journal articles.
  function buildZoteroItemForPaper(paper, collectionKeys) {
    const collections = (Array.isArray(collectionKeys) ? collectionKeys : [collectionKeys]).filter(Boolean);
    const rawDoi = String(paper?.doi ?? "").trim();
    const doi = SciSpaceDB.normalizeZoteroDoi(rawDoi);
    const arxivMatch = rawDoi.match(/arxiv[.:]?\/?([0-9]+\.[0-9]+(v\d+)?)/i);
    const arxivId = arxivMatch ? arxivMatch[1] : null;
    const item = {
      itemType: arxivId ? "preprint" : "journalArticle",
      title: String(paper?.title || "(no title)"),
      creators: zoteroCreatorsForPaper(paper),
      abstractNote: String(paper?.abstract || ""),
      DOI: doi || rawDoi,
      url: arxivId
        ? `https://arxiv.org/abs/${arxivId}`
        : String(paper?.paper_url || paper?.scispace_url || ""),
      date: String(paper?.date || ""),
      collections,
      tags: [],
      extra: paper?.tldr_raw ? `TLDR: ${paper.tldr_raw}` : "",
      relations: {}
    };
    if (arxivId) {
      item.repository = "arXiv";
      item.archiveID = `arXiv:${arxivId}`;
    } else {
      const journal = zoteroJournalName(paper);
      if (journal) item.publicationTitle = journal;
    }
    return item;
  }

  async function zoteroGetItem(apiKey, library, itemKey, delayMs) {
    const res = await zoteroRequest(
      apiKey,
      `${zoteroLibraryPath(library)}/items/${encodeURIComponent(itemKey)}`,
      { delayMs }
    );
    return res.data && typeof res.data === "object" ? res.data : null;
  }

  async function zoteroPatchItem(apiKey, library, itemKey, version, patch, delayMs) {
    if (!Number.isFinite(version)) {
      throw new Error("A Zotero item version is required before updating it.");
    }
    const res = await zoteroRequest(
      apiKey,
      `${zoteroLibraryPath(library)}/items/${encodeURIComponent(itemKey)}`,
      {
        method: "PATCH",
        delayMs: zoteroWriteDelay(delayMs),
        headers: { "If-Unmodified-Since-Version": String(version) },
        body: patch
      }
    );
    return res;
  }

  async function zoteroPostItems(apiKey, library, items, delayMs) {
    return zoteroRequest(apiKey, `${zoteroLibraryPath(library)}/items`, {
      method: "POST",
      delayMs: zoteroWriteDelay(delayMs),
      headers: { "Zotero-Write-Token": zoteroWriteToken() },
      body: items
    });
  }

  async function zoteroAddItemsToCollection(apiKey, library, collectionKey, itemKeys, delayMs) {
    return zoteroRequest(
      apiKey,
      `${zoteroLibraryPath(library)}/collections/${encodeURIComponent(collectionKey)}/items`,
      {
        method: "POST",
        delayMs: zoteroWriteDelay(delayMs),
        headers: {
          "Zotero-Write-Token": zoteroWriteToken(),
          "Content-Type": "text/plain"
        },
        // Zotero expects a space-delimited list of item keys as plain text;
        // JSON bodies on this endpoint are rejected with HTTP 400.
        rawBody: true,
        body: itemKeys.join(" ")
      }
    );
  }

  // Reuses a stored collection key when it still exists, otherwise finds the
  // collection by query name or creates it. One collection per search run.
  async function ensureZoteroCollectionRecords(apiKey, library, runs, delayMs) {
    const collections = await listZoteroCollections(apiKey, library, delayMs);
    const byKey = new Map(collections.map(collection => [collection.key, collection]));
    const records = [];
    let createdCount = 0;
    for (const run of runs) {
      if (stopRequested) throw new QueueStopError();
      const name = String(run.query || "").trim();
      if (!name) throw new Error("A selected search run has an empty query.");
      if (name.length > 255) {
        throw new Error(`Query exceeds Zotero's 255-character collection name limit: ${shortQuery(name, 60)}`);
      }
      const stored = await SciSpaceDB.getZoteroCollection(library.id, run.id);
      let collection = stored?.collection_key ? byKey.get(stored.collection_key) : null;
      let created = false;
      if (!collection) collection = findZoteroCollectionByName(collections, name);
      if (!collection) {
        const res = await zoteroRequest(apiKey, `${zoteroLibraryPath(library)}/collections`, {
          method: "POST",
          delayMs: zoteroWriteDelay(delayMs),
          headers: { "Zotero-Write-Token": zoteroWriteToken() },
          body: [{ name, parentCollection: false }]
        });
        const key = zoteroCreatedKey(res.data);
        if (!key) throw new Error(`Zotero did not return a collection key for "${shortQuery(name, 48)}".`);
        collection = { key, version: res.version, data: { name, parentCollection: false } };
        collections.push(collection);
        byKey.set(key, collection);
        created = true;
        createdCount += 1;
      }
      const record = {
        library_id: library.id,
        run_id: run.id,
        query: name,
        name: collection.data?.name || stored?.name || name,
        collection_key: collection.key,
        version: collection.version ?? collection.data?.version ?? stored?.version ?? null,
        created,
        fetched_at: new Date().toISOString()
      };
      await SciSpaceDB.saveZoteroCollection(record);
      records.push({ run, name, collection_key: collection.key, collection, created });
    }
    return { records, createdCount };
  }

  function findZoteroCollectionByName(collections, name) {
    const target = normalizeZoteroCollectionName(name);
    return collections.find(collection => {
      const data = collection?.data || {};
      if (data.parentCollection && data.parentCollection !== false) return false;
      return normalizeZoteroCollectionName(data.name) === target;
    }) || null;
  }

  function zoteroIndexEntry(item) {
    if (!item || !item.key || item.data?.deleted) return null;
    const doi = SciSpaceDB.normalizeZoteroDoi(item.data?.DOI);
    const titleKey = zoteroTitleKey(item.data?.title, item.data?.date);
    if (!doi && !titleKey) return null;
    const version = Number.isFinite(item.version)
      ? item.version
      : (Number.isFinite(item.data?.version) ? item.data.version : null);
    return {
      key: item.key,
      version,
      title: item.data?.title || null,
      date: item.data?.date || null,
      doi: doi || null,
      title_key: titleKey || null,
      item_type: item.data?.itemType || null,
      collections: Array.isArray(item.data?.collections) ? [...item.data.collections] : []
    };
  }

  function zoteroMapsFromIndexRows(rows) {
    const byDoi = new Map();
    const byTitle = new Map();
    for (const row of rows) {
      if (!row?.key) continue;
      if (row.doi && !byDoi.has(row.doi)) byDoi.set(row.doi, row);
      if (row.title_key && !byTitle.has(row.title_key)) byTitle.set(row.title_key, row);
    }
    return { byDoi, byTitle };
  }

  async function zoteroSaveLibraryVersion(library, version) {
    const parsed = zoteroNumberOrNull(version);
    if (!library?.id || parsed === null) return;
    const current = zoteroNumberOrNull(library.version);
    const nextVersion = current !== null ? Math.max(current, parsed) : parsed;
    const updated = {
      ...library,
      version: nextVersion,
      version_fetched_at: new Date().toISOString()
    };
    await SciSpaceDB.saveZoteroLibrary(updated);
    const cached = zoteroLibrariesCache.find(item => String(item.id) === String(library.id));
    if (cached) Object.assign(cached, updated);
    Object.assign(library, updated);
  }

  // Keeps a local mirror of the library's top-level items. Once a
  // Last-Modified-Version is stored, only items changed since that version
  // are requested (`since=<version>` plus If-Modified-Since-Version → 304 when
  // nothing changed), instead of re-downloading the whole library every time.
  async function syncZoteroLibraryIndex(apiKey, library, delayMs, onProgress) {
    const libraryPath = `${zoteroLibraryPath(library)}/items/top`;
    const storedRows = await SciSpaceDB.getZoteroIndexByLibrary(library.id);
    const storedVersion = zoteroNumberOrNull(library.version);
    const canIncrement = storedVersion !== null && storedVersion > 0 && storedRows.length > 0;

    if (!canIncrement) {
      const collected = [];
      let start = 0;
      let total = null;
      let latestVersion = storedVersion;
      const seenKeys = new Set();
      for (;;) {
        if (stopRequested) throw new QueueStopError();
        const res = await zoteroRequest(apiKey, `${libraryPath}?limit=${ZOTERO_PAGE_SIZE}&start=${start}`, { delayMs });
        if (total === null && Number.isFinite(res.totalResults)) total = res.totalResults;
        if (Number.isFinite(res.version)) latestVersion = latestVersion === null ? res.version : Math.max(latestVersion, res.version);
        const page = Array.isArray(res.data) ? res.data : [];
        for (const item of page) {
          const entry = zoteroIndexEntry(item);
          if (!entry || seenKeys.has(entry.key)) continue;
          seenKeys.add(entry.key);
          collected.push({ ...entry, library_id: String(library.id) });
        }
        start += page.length;
        const done = page.length < ZOTERO_PAGE_SIZE || (total !== null && start >= total);
        onProgress?.({ scanned: start, total, done, changed: collected.length, mode: "full" });
        if (done || !page.length) break;
      }
      await SciSpaceDB.replaceZoteroIndexForLibrary(library.id, collected);
      await zoteroSaveLibraryVersion(library, latestVersion);
      const { byDoi, byTitle } = zoteroMapsFromIndexRows(collected);
      return {
        byDoi,
        byTitle,
        scanned: collected.length,
        total: collected.length,
        changed: collected.length,
        notModified: false,
        mode: "full",
        version: latestVersion
      };
    }

    const changedByKey = new Map();
    const deletedKeys = new Set();
    let start = 0;
    let total = null;
    let changedCount = 0;
    let latestVersion = storedVersion;
    let notModified = false;
    let firstRequest = true;
    for (;;) {
      if (stopRequested) throw new QueueStopError();
      const headers = firstRequest ? { "If-Modified-Since-Version": String(storedVersion) } : {};
      const res = await zoteroRequest(
        apiKey,
        `${libraryPath}?limit=${ZOTERO_PAGE_SIZE}&start=${start}&since=${encodeURIComponent(String(storedVersion))}&includeTrashed=1`,
        { delayMs, headers }
      );
      if (res.notModified) {
        notModified = true;
        if (Number.isFinite(res.version)) latestVersion = Math.max(latestVersion, res.version);
        onProgress?.({ scanned: 0, total: storedRows.length, done: true, changed: 0, mode: "incremental", notModified: true });
        break;
      }
      if (total === null && Number.isFinite(res.totalResults)) total = res.totalResults;
      if (Number.isFinite(res.version)) latestVersion = Math.max(latestVersion, res.version);
      const page = Array.isArray(res.data) ? res.data : [];
      for (const item of page) {
        if (!item?.key) continue;
        changedCount += 1;
        if (item.data?.deleted) {
          deletedKeys.add(String(item.key));
          changedByKey.delete(String(item.key));
          continue;
        }
        const entry = zoteroIndexEntry(item);
        if (!entry) continue;
        deletedKeys.delete(String(item.key));
        changedByKey.set(String(entry.key), { ...entry, library_id: String(library.id) });
      }
      start += page.length;
      firstRequest = false;
      const done = page.length < ZOTERO_PAGE_SIZE || (total !== null && start >= total);
      onProgress?.({ scanned: start, total, done, changed: changedCount, mode: "incremental" });
      if (done || !page.length) break;
    }

    if (!notModified) {
      const merged = new Map(storedRows.map(row => [String(row.key), row]));
      for (const key of deletedKeys) merged.delete(key);
      for (const [key, entry] of changedByKey) merged.set(key, entry);
      await SciSpaceDB.replaceZoteroIndexForLibrary(library.id, [...merged.values()]);
      if (deletedKeys.size) await SciSpaceDB.deleteZoteroItemsByKeys(library.id, [...deletedKeys]);
    }
    await zoteroSaveLibraryVersion(library, latestVersion);
    const currentRows = notModified ? storedRows : await SciSpaceDB.getZoteroIndexByLibrary(library.id);
    const { byDoi, byTitle } = zoteroMapsFromIndexRows(currentRows);
    return {
      byDoi,
      byTitle,
      scanned: notModified ? 0 : changedCount,
      total: currentRows.length,
      changed: notModified ? 0 : changedCount,
      notModified,
      mode: "incremental",
      version: latestVersion
    };
  }

  async function listZoteroCollections(apiKey, library, delayMs) {
    const collections = [];
    let start = 0;
    for (;;) {
      if (stopRequested) throw new QueueStopError();
      const res = await zoteroRequest(
        apiKey,
        `${zoteroLibraryPath(library)}/collections?limit=${ZOTERO_PAGE_SIZE}&start=${start}`,
        { delayMs }
      );
      const page = Array.isArray(res.data) ? res.data : [];
      collections.push(...page);
      start += page.length;
      if (page.length < ZOTERO_PAGE_SIZE) break;
      if (Number.isFinite(res.totalResults) && start >= res.totalResults) break;
    }
    return collections;
  }

  async function buildZoteroRunData(run) {
    let ids = Array.isArray(run.unique_ids) ? run.unique_ids.filter(Boolean) : [];
    if (!ids.length) ids = await SciSpaceDB.getUniqueIdsForRun(run.id);
    const papers = await SciSpaceDB.getPapersByIds(ids);
    const byId = new Map(papers.map(paper => [paper.unique_id, paper]));
    const doiEntries = new Map();
    const missingDoi = [];
    for (const uniqueId of ids) {
      const paper = byId.get(uniqueId);
      const doi = SciSpaceDB.normalizeZoteroDoi(paper?.doi);
      if (!doi) {
        missingDoi.push(uniqueId);
        continue;
      }
      if (!doiEntries.has(doi)) {
        doiEntries.set(doi, {
          doi,
          unique_ids: [],
          title: paper?.title || null,
          raw_doi: paper?.doi || null
        });
      }
      doiEntries.get(doi).unique_ids.push(uniqueId);
    }
    return { run, ids, papers, dois: [...doiEntries.values()], missingDoi };
  }

  function selectedZoteroLibrary() {
    const select = $("#zoteroLibrarySelect");
    if (!select) return null;
    return zoteroLibrariesCache.find(library => library.id === select.value) || null;
  }

  function selectedZoteroRuns() {
    if ($("#zoteroAllRuns")?.checked) {
      return runsCache.filter(run => (Array.isArray(run.unique_ids) && run.unique_ids.length) || Number(run.paper_count || 0) > 0);
    }
    const select = $("#zoteroRunSelect");
    const run = select ? runsCache.find(item => item.id === select.value) : null;
    return run ? [run] : [];
  }

  function setZoteroProgress(value, max, text = null) {
    const bar = $("#zoteroProgress");
    if (!bar) return;
    const safeMax = Math.max(1, Number(max) || 0);
    bar.max = safeMax;
    bar.value = Math.min(Math.max(Number(value) || 0, 0), safeMax);
    if (text !== null) $("#zoteroProgressText").textContent = text;
  }

  function syncZoteroRunSelectState() {
    const select = $("#zoteroRunSelect");
    if (!select) return;
    select.disabled = !runsCache.length || Boolean($("#zoteroAllRuns")?.checked);
  }

  function updateZoteroKeyStatus(apiKey) {
    const input = $("#zoteroApiKey");
    const status = $("#zoteroKeyStatus");
    const clear = $("#clearZoteroKey");
    if (!input || !status) return;
    status.dataset.saved = apiKey ? "true" : "false";
    if (apiKey) {
      input.placeholder = `Saved key ends with …${apiKey.slice(-4)} — paste a new key to replace it`;
      status.textContent = "Zotero API key saved in IndexedDB meta.";
      if (clear) clear.disabled = taskRunning;
    } else {
      input.placeholder = "Paste a Zotero API key with library write access";
      status.textContent = "No Zotero API key saved yet.";
      if (clear) clear.disabled = true;
    }
  }

  function updateZoteroLibraryDetail() {
    const library = selectedZoteroLibrary();
    const detail = $("#zoteroLibraryDetail");
    if (!detail) return;
    if (!library) {
      detail.textContent = "";
      return;
    }
    const items = Number.isFinite(library.num_items) ? `${library.num_items.toLocaleString()} items` : "item count unknown";
    detail.textContent = `${library.library_type === "user" ? zoteroLibraryRef(library) : `Group ${library.group_id}`} · ${library.role} · libraryEditing: ${library.library_editing || "unknown"} · ${items}`;
  }

  function renderZoteroLibraries(libraries) {
    const select = $("#zoteroLibrarySelect");
    if (!select) return;
    const previous = select.value;
    if (!libraries.length) {
      select.innerHTML = '<option value="">No writable library stored — find libraries first</option>';
      select.disabled = true;
      updateZoteroLibraryDetail();
      return;
    }
    select.disabled = false;
    select.innerHTML = libraries.map(library => `
      <option value="${escapeHtml(library.id)}">${escapeHtml(library.name)} · ${escapeHtml(library.role || "member")} · ${Number(library.num_items || 0).toLocaleString()} items</option>
    `).join("");
    select.value = libraries.some(library => library.id === previous) ? previous : libraries[0].id;
    updateZoteroLibraryDetail();
  }

  function renderZoteroRunOptions(runs) {
    const select = $("#zoteroRunSelect");
    if (!select) return;
    if (!runs.length) {
      select.innerHTML = '<option value="">No search run yet — collect a query first</option>';
      syncZoteroRunSelectState();
      return;
    }
    const previous = select.value;
    select.innerHTML = runs.map(run => `
      <option value="${escapeHtml(run.id)}">${escapeHtml(shortQuery(run.query))} · ${Number(run.paper_count || 0)} papers</option>
    `).join("");
    select.value = runs.some(run => run.id === previous) ? previous : runs[0].id;
    syncZoteroRunSelectState();
  }

  function renderZoteroCollectionList(collections) {
    const container = $("#zoteroCollectionList");
    if (!container) return;
    if (!collections.length) {
      container.innerHTML = '<p class="muted small">No Zotero collection stored yet.</p>';
      return;
    }
    container.innerHTML = collections.slice(0, 12).map(record => {
      const library = zoteroLibrariesCache.find(item => item.id === record.library_id);
      return `
        <article class="run-item">
          <div class="run-query" title="${escapeHtml(record.query || record.name || "")}">${escapeHtml(shortQuery(record.query || record.name || "", 90))}</div>
          <div class="run-meta">
            <span>${escapeHtml(library?.name || `Library ${record.library_id}`)} · ${record.created ? "created" : "reused"}</span>
            <span title="Zotero collection key">${escapeHtml(record.collection_key || "")}</span>
          </div>
        </article>
      `;
    }).join("");
  }

  function renderZoteroRunSummary(summaries) {
    const container = $("#zoteroRunSummary");
    if (!container) return;
    if (!summaries.length) {
      container.innerHTML = '<p class="muted small">No Zotero run summary yet.</p>';
      return;
    }
    container.innerHTML = summaries.map(summary => {
      let label = "Library check";
      let bits;
      if (summary.kind === "save") {
        label = "Saved papers";
        bits = [`${summary.created} created`, `${summary.linked} added`, `${summary.already} already present`];
        if (summary.failed) bits.push(`${summary.failed} failed`);
        bits.push(`of ${summary.total} paper(s)`);
      } else if (summary.kind === "fetch") {
        label = "Item keys";
        bits = [`${summary.mapped} / ${summary.total} DOI(s) mapped`, `${summary.stored} key row(s)`];
        if (summary.missing_doi) bits.push(`${summary.missing_doi} paper(s) without DOI`);
      } else {
        bits = [`${summary.found} / ${summary.total} DOI(s) in library`, `${summary.missing} missing`];
        if (summary.in_collection !== null && summary.in_collection !== undefined) {
          bits.push(`${summary.in_collection} in collection`);
        }
        if (summary.missing_doi) bits.push(`${summary.missing_doi} paper(s) without DOI`);
      }
      return `
        <article class="run-item">
          <div class="run-query" title="${escapeHtml(summary.query)}">${escapeHtml(shortQuery(summary.query, 90))}</div>
          <div class="run-meta">
            <span>${escapeHtml(label)} · ${escapeHtml(bits.join(" · "))}</span>
            <span title="${escapeHtml(summary.last_error || "Zotero collection key")}">${escapeHtml(summary.library_name ? `${summary.library_ref || `${summary.library_name} (group ${summary.library_group_id})`} · ` : "")}${escapeHtml(summary.collection_key || "no collection")}</span>
          </div>
          ${summary.last_error ? `<div class="muted small">${escapeHtml(shortQuery(summary.last_error, 300))}</div>` : ""}
        </article>
      `;
    }).join("");
  }

  function clearZoteroSummary() {
    const container = $("#zoteroRunSummary");
    if (container) container.innerHTML = '<p class="muted small">Working…</p>';
  }

  async function renderZoteroRunDois() {
    const token = ++zoteroDoiRenderToken;
    const textarea = $("#zoteroDoiList");
    const count = $("#countRunDois");
    if (!textarea) return;
    const runs = selectedZoteroRuns();
    if (!runs.length) {
      textarea.value = "";
      if (count) count.textContent = "0";
      return;
    }

    const blocks = [];
    let totalDois = 0;
    let totalPapersWithoutDoi = 0;
    for (const run of runs) {
      const data = await buildZoteroRunData(run);
      if (token !== zoteroDoiRenderToken) return;
      totalDois += data.dois.length;
      totalPapersWithoutDoi += data.missingDoi.length;
      const header = `Query: ${run.query}`;
      const missingNote = data.missingDoi.length ? `, ${data.missingDoi.length} without DOI` : "";
      const sub = `DOIs (${data.dois.length} of ${data.ids.length} paper${data.ids.length === 1 ? "" : "s"}${missingNote}):`;
      blocks.push([header, sub, ...data.dois.map(entry => entry.doi)].join("\n"));
    }
    if (token !== zoteroDoiRenderToken) return;
    textarea.value = blocks.join("\n\n---\n\n");
    if (count) count.textContent = totalDois.toLocaleString();
    if (!textarea.value && !taskRunning && totalPapersWithoutDoi) {
      $("#zoteroDetail").textContent = `${totalPapersWithoutDoi} paper(s) in the selected run have no DOI.`;
    }
  }

  function noteRunFromSelect() {
    const select = $("#noteRunSelect");
    if (!select?.value) return null;
    return runsCache.find(run => run.id === select.value) || null;
  }

  function renderNoteRunOptions(runs) {
    const select = $("#noteRunSelect");
    if (!select) return;
    const usable = runs.filter(run => (Array.isArray(run.unique_ids) && run.unique_ids.length) || Number(run.paper_count || 0) > 0);
    if (!usable.length) {
      select.innerHTML = '<option value="">No search run with papers yet — collect a query first</option>';
      select.disabled = true;
      return;
    }
    const previous = select.value;
    select.innerHTML = usable.map(run => `
      <option value="${escapeHtml(run.id)}">${escapeHtml(shortQuery(run.query))} · ${Number(run.paper_count || run.unique_ids?.length || 0)} papers</option>
    `).join("");
    select.value = usable.some(run => run.id === previous) ? previous : usable[0].id;
    select.disabled = false;
  }

  function updateNoteSelectedCount() {
    const count = $$(".note-paper-check").filter(input => input.checked).length;
    const label = $("#noteSelectedCount");
    if (label) label.textContent = `${count} / 5 selected`;
  }

  async function renderNotePaperPicker() {
    const token = ++notePaperRenderToken;
    const container = $("#notePaperList");
    if (!container) return;
    const run = noteRunFromSelect();
    if (!run) {
      container.innerHTML = '<p class="muted small">Select a search run to list its first 20 papers.</p>';
      updateNoteSelectedCount();
      return;
    }
    let ids = Array.isArray(run.unique_ids) ? run.unique_ids.filter(Boolean) : [];
    if (!ids.length) ids = await SciSpaceDB.getUniqueIdsForRun(run.id);
    const topIds = ids.slice(0, 20);
    if (!topIds.length) {
      container.innerHTML = '<p class="muted small">This search run has no papers.</p>';
      updateNoteSelectedCount();
      return;
    }
    const library = selectedZoteroLibrary();
    const [papers, allRows] = await Promise.all([
      SciSpaceDB.getPapersByIds(topIds),
      SciSpaceDB.getZoteroItems()
    ]);
    if (token !== notePaperRenderToken) return;
    const paperById = new Map((Array.isArray(papers) ? papers : []).map(paper => [paper.unique_id, paper]));
    const rowsByUniqueId = new Map();
    const rowsByDoi = new Map();
    for (const row of (Array.isArray(allRows) ? allRows : [])) {
      if (row?.unique_id) {
        if (!rowsByUniqueId.has(row.unique_id)) rowsByUniqueId.set(row.unique_id, []);
        rowsByUniqueId.get(row.unique_id).push(row);
      }
      if (row?.doi) {
        const doi = SciSpaceDB.normalizeZoteroDoi(row.doi);
        if (!rowsByDoi.has(doi)) rowsByDoi.set(doi, []);
        rowsByDoi.get(doi).push(row);
      }
    }
    const pickRow = candidates => {
      if (!candidates?.length) return null;
      return candidates.find(row => library && String(row.library_id) === String(library.id)) || candidates[0];
    };
    container.innerHTML = topIds.map((uniqueId, index) => {
      const paper = paperById.get(uniqueId) || null;
      const doi = SciSpaceDB.normalizeZoteroDoi(paper?.doi);
      const candidates = rowsByUniqueId.get(uniqueId) || (doi ? rowsByDoi.get(doi) : null) || [];
      const zoteroRow = pickRow(candidates);
      const rowLibrary = zoteroRow
        ? zoteroLibrariesCache.find(item => String(item.id) === String(zoteroRow.library_id)) || null
        : null;
      const keyLabel = zoteroRow?.key
        ? `Zotero key ${zoteroRow.key} · ${rowLibrary ? zoteroLibraryRef(rowLibrary) : `Library ${zoteroRow.library_id}`}`
        : (library ? `no Zotero key yet in ${library.name}` : "no Zotero key yet");
      const title = paper?.title || `Paper ${uniqueId}`;
      const checked = index < Math.min(5, topIds.length) ? " checked" : "";
      return `
        <label class="checkbox-line note-paper-item">
          <input type="checkbox" class="note-paper-check" value="${escapeHtml(uniqueId)}" data-index="${index}"${checked}>
          <span><strong>${index + 1}.</strong> ${escapeHtml(shortQuery(title, 110))}<br><span class="muted small">${escapeHtml(doi || "no DOI")} · ${escapeHtml(keyLabel)}</span></span>
        </label>
      `;
    }).join("");
    updateNoteSelectedCount();
  }

  function renderZoteroNoteList(batches) {
    const container = $("#noteInsightList");
    if (!container) return;
    zoteroBatchesCache = Array.isArray(batches) ? batches : [];

    const filterSelect = $("#noteFilterRun");
    if (filterSelect) {
      const previous = filterSelect.value;
      const batchesForOptions = zoteroBatchesCache;
      const runIds = [...new Set(batchesForOptions.map(record => String(record.run_id || "")).filter(Boolean))];
      filterSelect.innerHTML = `<option value="">All queries</option>${runIds.map(runId => {
        const run = runsCache.find(item => item.id === runId) || null;
        const query = run?.query || batchesForOptions.find(record => String(record.run_id) === runId)?.query || runId;
        return `<option value="${escapeHtml(runId)}">${escapeHtml(shortQuery(query, 70))}</option>`;
      }).join("")}`;
      filterSelect.value = runIds.includes(previous) ? previous : "";
    }

    const filter = filterSelect?.value || "";
    const visible = zoteroBatchesCache.filter(record => !filter || String(record.run_id) === filter);
    if (!visible.length) {
      container.innerHTML = filter
        ? '<p class="muted small">No global insight batch stored for this query yet.</p>'
        : '<p class="muted small">No global insight batch stored yet.</p>';
      return;
    }
    const sorted = [...visible].sort((a, b) => {
      if (String(a.run_id) === String(b.run_id)) {
        const startA = insightBlockStart(a);
        const startB = insightBlockStart(b);
        if (startA !== null && startB !== null && startA !== startB) return startA - startB;
      }
      return String(b.fetched_at || "").localeCompare(String(a.fetched_at || ""));
    });
    container.innerHTML = sorted.map(record => {
      const papers = Array.isArray(record.paper_unique_ids) ? record.paper_unique_ids.length : 0;
      const linked = Array.isArray(record.linked_item_keys) ? record.linked_item_keys : [];
      const library = zoteroLibrariesCache.find(item => String(item.id) === String(record.note_library_id)) ||
        zoteroLibrariesCache.find(item => String(item.group_id) === String(record.note_library_id)) || null;
      const group = record.note_key
        ? (library ? zoteroLibraryRef(library) : (record.note_library_id ? `Library ${record.note_library_id}` : "Library unknown"))
        : null;
      const note = record.note_key ? `Note ${record.note_key}` : "No Zotero note yet";
      const error = record.note_error ? ` · ${record.note_error}` : "";
      return `
        <article class="run-item">
          <div class="run-query" title="${escapeHtml(record.query || "")}">${escapeHtml(shortQuery(record.query || "", 90))}</div>
          <div class="run-meta">
            <span>${escapeHtml(insightBlockLabel(record))} · ${papers} paper(s) · ${linked.length} linked</span>
            <span>${escapeHtml(formatDate(record.fetched_at))}</span>
          </div>
          <div class="run-meta">
            <span>${escapeHtml(group || "Not synced to Zotero yet")} · ${escapeHtml(note)}${escapeHtml(error)}</span>
            ${linked.length ? `<span title="${escapeHtml(linked.join(", "))}">Item keys ${escapeHtml(linked.slice(0, 3).join(", "))}${linked.length > 3 ? ` +${linked.length - 3}` : ""}</span>` : ""}
          </div>
        </article>
      `;
    }).join("");
  }

  async function refreshZoteroPanel() {
    try {
      const [apiKey, libraries, collections, items, batches] = await Promise.all([
        SciSpaceDB.getZoteroApiKey(),
        SciSpaceDB.getZoteroLibraries(),
        SciSpaceDB.getZoteroCollections(),
        SciSpaceDB.getZoteroItems(),
        SciSpaceDB.getGlobalInsightBatches()
      ]);
      zoteroLibrariesCache = libraries;
      zoteroCollectionsCache = collections;
      updateZoteroKeyStatus(apiKey);
      renderZoteroLibraries(libraries);
      renderZoteroRunOptions(runsCache);
      renderNoteRunOptions(runsCache);
      renderZoteroCollectionList(collections);
      renderZoteroNoteList(batches);
      $("#countZoteroLibraries").textContent = libraries.length.toLocaleString();
      $("#countZoteroCollections").textContent = collections.length.toLocaleString();
      $("#countZoteroItems").textContent = items.length.toLocaleString();
      await renderZoteroRunDois();
      await renderNotePaperPicker();
    } catch (error) {
      const status = $("#zoteroStatus");
      if (status) status.textContent = "Zotero panel error.";
      const detail = $("#zoteroDetail");
      if (detail) detail.textContent = error.message;
    }
  }

  async function saveZoteroApiKeyFromInput() {
    if (taskRunning) return;
    const input = $("#zoteroApiKey");
    const value = String(input?.value || "").trim();
    if (!value) return showToast("Paste a Zotero API key first.", true);
    try {
      await SciSpaceDB.saveZoteroApiKey(value);
      if (input) input.value = "";
      await refreshZoteroPanel();
      showToast("Zotero API key saved in IndexedDB meta.");
    } catch (error) {
      showToast(error.message, true);
    }
  }

  async function clearZoteroKey() {
    if (taskRunning) return;
    if (!confirm("Forget the saved Zotero API key? Stored groups, collections and item keys stay in IndexedDB.")) return;
    try {
      await SciSpaceDB.clearZoteroApiKey();
      await refreshZoteroPanel();
      showToast("Zotero API key removed from IndexedDB meta.");
    } catch (error) {
      showToast(error.message, true);
    }
  }

  async function copyZoteroDois(doisOnly) {
    const textarea = $("#zoteroDoiList");
    const source = textarea?.value || "";
    if (!source.trim()) return showToast("No DOI list to copy.", true);
    const text = doisOnly
      ? source.split(/\r?\n/).map(line => line.trim()).filter(line => /^10\.\d{4,9}\//i.test(line)).join("\n")
      : source;
    if (!text) return showToast("No DOI line found to copy.", true);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      textarea.focus();
      textarea.select();
      document.execCommand("copy");
    }
    showToast(doisOnly ? "DOI list copied." : "Query and DOI list copied.");
  }

  async function findWritableGroups() {
    if (taskRunning) return;
    const apiKey = await SciSpaceDB.getZoteroApiKey();
    if (!apiKey) return showToast("Save your Zotero API key first.", true);

    setTaskRunning(true);
    stopRequested = false;
    clearZoteroSummary();
    const delayMs = safeDelay($("#zoteroDelay"));
    try {
      $("#zoteroStatus").textContent = "Verifying the Zotero API key…";
      $("#zoteroDetail").textContent = "GET /keys/current";
      setZoteroProgress(0, 1, "0 / 1");
      const keyRes = await zoteroRequest(apiKey, "/keys/current", { delayMs });
      const info = keyRes.data || {};
      const userID = Number(info.userID);
      if (!Number.isFinite(userID)) throw new Error("Zotero did not return a userID for this key.");
      await SciSpaceDB.setMetaValue("zotero_user_id", String(userID));
      if (info.username) await SciSpaceDB.setMetaValue("zotero_username", String(info.username));
      setZoteroProgress(1, 1, "1 / 1");

      $("#zoteroStatus").textContent = "Loading groups…";
      $("#zoteroDetail").textContent = `User ${userID}${info.username ? ` (${info.username})` : ""}`;
      const groups = [];
      let start = 0;
      for (;;) {
        if (stopRequested) throw new QueueStopError();
        const res = await zoteroRequest(
          apiKey,
          `/users/${userID}/groups?limit=${ZOTERO_PAGE_SIZE}&start=${start}`,
          { delayMs }
        );
        const page = Array.isArray(res.data) ? res.data : [];
        groups.push(...page);
        start += page.length;
        if (page.length < ZOTERO_PAGE_SIZE) break;
        if (Number.isFinite(res.totalResults) && start >= res.totalResults) break;
      }

      const writable = [];
      const previousLibraries = await SciSpaceDB.getZoteroLibraries();
      const previousById = new Map(previousLibraries.map(library => [String(library.id), library]));

      // The user's personal library is writable when the key grants
      // access.user.write; store it alongside group libraries with its own
      // sync version and timestamp.
      const userAccess = info.access?.user;
      if (userAccess && typeof userAccess === "object" && userAccess.write) {
        const userId = `user:${userID}`;
        const priorUser = previousById.get(userId) || null;
        writable.push({
          id: userId,
          user_id: userID,
          group_id: null,
          library_type: "user",
          name: info.username ? `${info.username} (personal library)` : "My Library",
          can_read: userAccess.library !== false,
          can_write: true,
          role: "owner",
          library_editing: null,
          num_items: null,
          url: info.username ? `https://www.zotero.org/${info.username}` : null,
          version: priorUser?.version ?? null,
          version_fetched_at: priorUser?.version_fetched_at ?? null,
          fetched_at: new Date().toISOString()
        });
      }

      for (let index = 0; index < groups.length; index += 1) {
        if (stopRequested) throw new QueueStopError();
        const group = groups[index];
        let detail = group;
        let data = detail?.data || {};
        if (!zoteroGroupHasRoleLists(detail)) {
          try {
            const res = await zoteroRequest(apiKey, `/groups/${encodeURIComponent(String(group.id))}`, { delayMs });
            detail = res.data || group;
            data = detail.data || data;
          } catch (error) {
            if (error instanceof QueueStopError) throw error;
          }
        }
        $("#zoteroStatus").textContent = `Checking group ${index + 1} of ${groups.length}`;
        $("#zoteroDetail").textContent = shortQuery(data.name || `Group ${group.id}`, 80);
        setZoteroProgress(index + 1, groups.length, `${index + 1} / ${groups.length}`);
        const grant = zoteroGroupGrant(info.access, group.id);
        const edit = zoteroGroupEditability(detail, userID);
        if (!grant?.write || !edit.editable) continue;
        const prior = previousById.get(String(group.id)) || null;
        writable.push({
          id: String(group.id),
          group_id: Number(group.id),
          library_type: "group",
          name: String(data.name || `Group ${group.id}`),
          can_read: Boolean(grant.library),
          can_write: true,
          role: edit.role,
          library_editing: data.libraryEditing || null,
          num_items: Number.isFinite(detail.meta?.numItems) ? detail.meta.numItems : null,
          url: detail.links?.alternate?.href || null,
          user_id: userID,
          version: prior?.version ?? null,
          version_fetched_at: prior?.version_fetched_at ?? null,
          fetched_at: new Date().toISOString()
        });
      }

      await SciSpaceDB.replaceZoteroLibraries(writable);
      $("#zoteroStatus").textContent = `Writable groups: ${writable.length} of ${groups.length}.`;
      $("#zoteroDetail").textContent = writable.length
        ? writable.map(library => library.library_type === "user"
          ? `${zoteroLibraryRef(library)} (${library.role})`
          : `${library.name} (${library.group_id}, ${library.role})`).join(" · ")
        : "This key has no group with write permission where your role can edit the library.";
      showToast(
        writable.length ? `Found ${writable.length} writable group(s).` : "No writable group found.",
        !writable.length
      );
    } catch (error) {
      if (error instanceof QueueStopError || stopRequested) {
        $("#zoteroStatus").textContent = "Group discovery stopped by user.";
      } else {
        $("#zoteroStatus").textContent = "Group discovery failed.";
        $("#zoteroDetail").textContent = error.message;
        showToast(error.message, true);
      }
    } finally {
      setTaskRunning(false);
      await refreshZoteroPanel();
    }
  }

  async function ensureZoteroCollections() {
    if (taskRunning) return;
    const apiKey = await SciSpaceDB.getZoteroApiKey();
    if (!apiKey) return showToast("Save your Zotero API key first.", true);
    const library = selectedZoteroLibrary();
    if (!library) return showToast("Choose a writable Zotero group first.", true);
    const runs = selectedZoteroRuns();
    if (!runs.length) return showToast("Choose a search run with papers first.", true);

    setTaskRunning(true);
    stopRequested = false;
    clearZoteroSummary();
    const delayMs = safeDelay($("#zoteroDelay"));
    try {
      $("#zoteroStatus").textContent = "Listing Zotero collections…";
      $("#zoteroDetail").textContent = `Library: ${library.name}`;
      setZoteroProgress(0, runs.length, `0 / ${runs.length}`);
      const collections = await listZoteroCollections(apiKey, library, delayMs);
      let createdCount = 0;
      for (let index = 0; index < runs.length; index += 1) {
        if (stopRequested) throw new QueueStopError();
        const run = runs[index];
        const name = String(run.query || "").trim();
        if (!name) continue;
        if (name.length > 255) {
          throw new Error(`Query exceeds Zotero's 255-character collection name limit: ${shortQuery(name, 60)}`);
        }
        $("#zoteroStatus").textContent = `Collections: run ${index + 1} of ${runs.length}`;
        $("#zoteroDetail").textContent = shortQuery(name, 80);
        let collection = findZoteroCollectionByName(collections, name);
        let created = false;
        if (!collection) {
          const res = await zoteroRequest(apiKey, `${zoteroLibraryPath(library)}/collections`, {
            method: "POST",
            delayMs,
            headers: { "Zotero-Write-Token": zoteroWriteToken() },
            body: [{ name, parentCollection: false }]
          });
          const key = zoteroCreatedKey(res.data);
          if (!key) throw new Error(`Zotero did not return a collection key for "${shortQuery(name, 48)}".`);
          collection = { key, version: res.version, data: { name, parentCollection: false } };
          collections.push(collection);
          created = true;
          createdCount += 1;
        }
        await SciSpaceDB.saveZoteroCollection({
          library_id: library.id,
          run_id: run.id,
          query: name,
          name: collection.data?.name || name,
          collection_key: collection.key,
          version: collection.version ?? collection.data?.version ?? null,
          created,
          fetched_at: new Date().toISOString()
        });
        setZoteroProgress(index + 1, runs.length, `${index + 1} / ${runs.length}`);
      }
      await refreshZoteroPanel();
      $("#zoteroStatus").textContent = `Collections ready: ${runs.length} run(s), ${createdCount} created.`;
      $("#zoteroDetail").textContent = `Library: ${library.name}. Collection keys are stored in zoteroCollections.`;
      showToast(`Zotero collections ready (${createdCount} new).`);
    } catch (error) {
      if (error instanceof QueueStopError || stopRequested) {
        $("#zoteroStatus").textContent = "Collection scan stopped by user.";
        $("#zoteroDetail").textContent = "Completed collections remain stored.";
      } else {
        $("#zoteroStatus").textContent = "Collection scan failed.";
        $("#zoteroDetail").textContent = error.message;
        showToast(error.message, true);
      }
    } finally {
      setTaskRunning(false);
      await refreshZoteroPanel();
    }
  }

  async function checkZoteroDois() {
    if (taskRunning) return;
    const apiKey = await SciSpaceDB.getZoteroApiKey();
    if (!apiKey) return showToast("Save your Zotero API key first.", true);
    const library = selectedZoteroLibrary();
    if (!library) return showToast("Choose a writable Zotero group first.", true);
    const runs = selectedZoteroRuns();
    if (!runs.length) return showToast("Choose a search run with papers first.", true);

    setTaskRunning(true);
    stopRequested = false;
    clearZoteroSummary();
    const delayMs = safeDelay($("#zoteroDelay"));
    try {
      const runData = [];
      for (const run of runs) runData.push(await buildZoteroRunData(run));
      const totalDois = runData.reduce((sum, data) => sum + data.dois.length, 0);
      if (!totalDois) {
        $("#zoteroStatus").textContent = "No DOI found in the selected run(s).";
        $("#zoteroDetail").textContent = "Papers without a DOI field cannot be matched in Zotero.";
        return;
      }

      $("#zoteroStatus").textContent = `Syncing ${library.name} items…`;
      $("#zoteroDetail").textContent = "Reading top-level Zotero items; only changes are fetched after the first sync.";
      setZoteroProgress(0, 1, "0 items");
      const {
        byDoi, scanned, total: indexedTotal, changed, notModified, mode
      } = await syncZoteroLibraryIndex(
        apiKey,
        library,
        delayMs,
        ({ scanned: count, total: known, changed: changedCount, mode: scanMode, notModified: unchanged }) => {
          if (unchanged) {
            setZoteroProgress(0, 1, "up to date");
            $("#zoteroDetail").textContent = "Zotero returned HTTP 304 — no library changes since the last sync.";
            return;
          }
          setZoteroProgress(count, known || count || 1, `${count}${known ? ` / ${known}` : ""} items`);
          $("#zoteroDetail").textContent = scanMode === "incremental"
            ? `Downloaded ${changedCount} changed item(s) since the last sync.`
            : `Scanned ${count} library item(s)${known ? ` of ${known}` : ""}.`;
        }
      );

      const summaries = [];
      let foundTotal = 0;
      for (const data of runData) {
        const collection = await SciSpaceDB.getZoteroCollection(library.id, data.run.id);
        let found = 0;
        let inCollection = 0;
        for (const entry of data.dois) {
          const item = byDoi.get(entry.doi);
          if (!item) continue;
          found += 1;
          if (collection && item.collections.includes(collection.collection_key)) inCollection += 1;
        }
        foundTotal += found;
        summaries.push({
          kind: "check",
          run_id: data.run.id,
          query: data.run.query,
          total: data.dois.length,
          found,
          missing: data.dois.length - found,
          in_collection: collection ? inCollection : null,
          collection_key: collection?.collection_key || null,
          missing_doi: data.missingDoi.length
        });
      }

      renderZoteroRunSummary(summaries);
      setZoteroProgress(foundTotal, totalDois, `${foundTotal} / ${totalDois}`);
      $("#zoteroStatus").textContent = `Library check complete: ${foundTotal} of ${totalDois} DOI(s) found.`;
      $("#zoteroDetail").textContent = `${notModified ? "Library up to date (HTTP 304)" : mode === "incremental" ? `${changed} changed item(s) downloaded` : `${scanned} library item(s) scanned`} · ${indexedTotal} indexed · ${summaries.length} run(s).`;
      showToast(`Zotero check: ${foundTotal} of ${totalDois} DOIs present.`);
    } catch (error) {
      if (error instanceof QueueStopError || stopRequested) {
        $("#zoteroStatus").textContent = "Library check stopped by user.";
        $("#zoteroDetail").textContent = "No item keys were changed.";
      } else {
        $("#zoteroStatus").textContent = "Library check failed.";
        $("#zoteroDetail").textContent = error.message;
        showToast(error.message, true);
      }
    } finally {
      setTaskRunning(false);
      await refreshZoteroPanel();
    }
  }

  async function fetchZoteroItemKeys() {
    if (taskRunning) return;
    const apiKey = await SciSpaceDB.getZoteroApiKey();
    if (!apiKey) return showToast("Save your Zotero API key first.", true);
    const library = selectedZoteroLibrary();
    if (!library) return showToast("Choose a writable Zotero group first.", true);
    const runs = selectedZoteroRuns();
    if (!runs.length) return showToast("Choose a search run with papers first.", true);

    setTaskRunning(true);
    stopRequested = false;
    clearZoteroSummary();
    const delayMs = safeDelay($("#zoteroDelay"));
    try {
      const runData = [];
      for (const run of runs) runData.push(await buildZoteroRunData(run));
      const totalDois = new Set(runData.flatMap(data => data.dois.map(entry => entry.doi))).size;
      if (!totalDois) {
        $("#zoteroStatus").textContent = "No DOI found in the selected run(s).";
        $("#zoteroDetail").textContent = "Papers without a DOI field cannot be matched in Zotero.";
        return;
      }

      const itemByDoi = new Map();
      let resolvedDois = 0;
      setZoteroProgress(0, totalDois, `0 / ${totalDois}`);

      // One incremental library sync replaces the old per-collection scans
      // and fallback full scan. Cached items answer unchanged DOIs locally.
      $("#zoteroStatus").textContent = `Syncing ${library.name} items…`;
      $("#zoteroDetail").textContent = "Using the stored library version; only changed items are downloaded.";
      const { byDoi, notModified, mode, changed, total: indexedTotal } = await syncZoteroLibraryIndex(
        apiKey,
        library,
        delayMs,
        ({ scanned, total: known, changed: changedCount, mode: scanMode, notModified: unchanged }) => {
          if (unchanged) {
            $("#zoteroDetail").textContent = "Zotero returned HTTP 304 — no library changes since the last sync.";
            return;
          }
          $("#zoteroDetail").textContent = scanMode === "incremental"
            ? `Downloaded ${changedCount} changed item(s) since the last sync.`
            : `Scanned ${scanned} library item(s)${known ? ` of ${known}` : ""}.`;
        }
      );

      for (const data of runData) {
        for (const entry of data.dois) {
          if (itemByDoi.has(entry.doi)) continue;
          const item = byDoi.get(entry.doi);
          if (!item) continue;
          itemByDoi.set(entry.doi, item);
          resolvedDois += 1;
        }
      }
      setZoteroProgress(resolvedDois, totalDois, `${resolvedDois} / ${totalDois}`);
      if (notModified) $("#zoteroDetail").textContent = "Library up to date (HTTP 304); matched against the local index.";
      else if (mode === "incremental") $("#zoteroDetail").textContent = `${changed} changed item(s) merged · ${indexedTotal} item(s) indexed.`;

      const fetchedAt = new Date().toISOString();
      let storedRows = 0;
      const summaries = [];
      for (const data of runData) {
        const collection = await SciSpaceDB.getZoteroCollection(library.id, data.run.id);
        const rows = [];
        let mapped = 0;
        for (const entry of data.dois) {
          const item = itemByDoi.get(entry.doi);
          if (!item) continue;
          mapped += 1;
          const inRunCollection = Boolean(collection && item.collections.includes(collection.collection_key));
          for (const uniqueId of entry.unique_ids) {
            rows.push({
              library_id: library.id,
              library_group_id: library.group_id,
              run_id: data.run.id,
              unique_id: uniqueId,
              doi: entry.doi,
              key: item.key,
              version: item.version ?? null,
              title: item.title || entry.title || null,
              item_type: item.item_type || null,
              collections: item.collections,
              collection_key: collection?.collection_key || null,
              in_run_collection: inRunCollection,
              fetched_at: fetchedAt
            });
          }
        }
        const saved = await SciSpaceDB.saveZoteroItems(rows);
        storedRows += saved;
        summaries.push({
          kind: "fetch",
          run_id: data.run.id,
          query: data.run.query,
          total: data.dois.length,
          mapped,
          stored: saved,
          collection_key: collection?.collection_key || null,
          missing_doi: data.missingDoi.length
        });
      }

      renderZoteroRunSummary(summaries);
      setZoteroProgress(resolvedDois, totalDois, `${resolvedDois} / ${totalDois}`);
      $("#zoteroStatus").textContent = `Item keys fetched: ${resolvedDois} of ${totalDois} DOI(s) mapped.`;
      $("#zoteroDetail").textContent = `${storedRows} zoteroItems row(s) stored across ${runData.length} run(s).`;
      showToast(`Zotero item keys stored: ${storedRows} row(s).`);
    } catch (error) {
      if (error instanceof QueueStopError || stopRequested) {
        $("#zoteroStatus").textContent = "Item key fetch stopped by user.";
        $("#zoteroDetail").textContent = "Completed runs remain stored.";
      } else {
        $("#zoteroStatus").textContent = "Item key fetch failed.";
        $("#zoteroDetail").textContent = error.message;
        showToast(error.message, true);
      }
    } finally {
      setTaskRunning(false);
      await refreshZoteroPanel();
    }
  }

  function zoteroItemRowForSave(library, entry, fields = {}) {
    return {
      library_id: library.id,
      library_group_id: library.group_id,
      run_id: entry.run.id,
      unique_id: entry.uniqueId,
      doi: entry.doi || null,
      key: fields.key || entry.key,
      version: fields.version ?? null,
      title: entry.paper?.title || entry.scanned?.title || null,
      item_type: fields.item_type || entry.scanned?.item_type || null,
      collections: Array.isArray(fields.collections) ? [...new Set(fields.collections)] : [],
      collection_key: entry.collectionKey || null,
      in_run_collection: Boolean(fields.in_run_collection),
      fetched_at: new Date().toISOString()
    };
  }

  async function saveZoteroPapers() {
    if (taskRunning) return;
    const apiKey = await SciSpaceDB.getZoteroApiKey();
    if (!apiKey) return showToast("Save your Zotero API key first.", true);
    const library = selectedZoteroLibrary();
    if (!library) return showToast("Choose a writable Zotero group first.", true);
    const runs = selectedZoteroRuns();
    if (!runs.length) return showToast("Choose a search run with papers first.", true);

    setTaskRunning(true);
    stopRequested = false;
    clearZoteroSummary();
    const delayMs = safeDelay($("#zoteroDelay"));
    const summaries = new Map();
    let storedRows = 0;
    try {
      $("#zoteroStatus").textContent = "Preparing Zotero collections…";
      $("#zoteroDetail").textContent = `Library: ${library.name}`;
      setZoteroProgress(0, runs.length, `0 / ${runs.length}`);
      const { records: collectionRecords } = await ensureZoteroCollectionRecords(apiKey, library, runs, delayMs);
      const collectionByRunId = new Map(collectionRecords.map(record => [record.run.id, record.collection_key]));

      const runData = [];
      for (const run of runs) runData.push(await buildZoteroRunData(run));
      const entriesByRun = [];
      for (const data of runData) {
        const paperById = new Map((Array.isArray(data.papers) ? data.papers : []).map(paper => [paper.unique_id, paper]));
        const collectionKey = collectionByRunId.get(data.run.id);
        const summary = {
          kind: "save",
          run_id: data.run.id,
          query: data.run.query,
          total: data.ids.length,
          created: 0,
          linked: 0,
          already: 0,
          failed: 0,
          last_error: null,
          library_name: library.name,
          library_ref: zoteroLibraryRef(library),
          library_group_id: library.group_id ?? library.id,
          collection_key: collectionKey
        };
        summaries.set(data.run.id, summary);
        const entries = data.ids.map(uniqueId => {
          const paper = paperById.get(uniqueId) || null;
          const doi = SciSpaceDB.normalizeZoteroDoi(paper?.doi);
          return {
            run: data.run,
            uniqueId,
            paper,
            doi,
            collectionKey,
            titleKey: zoteroTitleKey(paper?.title, paper?.date),
            key: null,
            existing: false,
            version: null,
            collections: [],
            source: null,
            scanned: null,
            localRow: null
          };
        });
        entriesByRun.push({ data, entries, summary });
      }

      const totalPapers = entriesByRun.reduce((sum, group) => sum + group.entries.length, 0);
      if (!totalPapers) {
        $("#zoteroStatus").textContent = "No papers found in the selected run(s).";
        $("#zoteroDetail").textContent = "Collect search results before saving papers to Zotero.";
        return;
      }
      setZoteroProgress(0, totalPapers, `0 / ${totalPapers}`);

      const localItems = await SciSpaceDB.getZoteroItemsByLibrary(library.id);
      const localByUniqueId = new Map();
      const localByDoi = new Map();
      for (const row of localItems) {
        if (row?.unique_id) localByUniqueId.set(row.unique_id, row);
        if (row?.doi) localByDoi.set(SciSpaceDB.normalizeZoteroDoi(row.doi), row);
      }

      let needScan = false;
      for (const group of entriesByRun) {
        for (const entry of group.entries) {
          const local = localByUniqueId.get(entry.uniqueId) || (entry.doi ? localByDoi.get(entry.doi) : null);
          if (!local?.key) {
            needScan = true;
            continue;
          }
          entry.key = local.key;
          entry.existing = true;
          entry.localRow = local;
          entry.source = "local";
          entry.collections = Array.isArray(local.collections) ? [...local.collections] : [];
          entry.version = Number.isFinite(local.version) ? local.version : null;
        }
      }

      // One incremental library sync resolves every paper not mapped locally:
      // exact DOI first, normalized title + year only when there is no DOI.
      if (needScan) {
        $("#zoteroStatus").textContent = `Syncing ${library.name} for existing items…`;
        $("#zoteroDetail").textContent = "Using the stored library version; only changed items are downloaded.";
        const { byDoi, byTitle } = await syncZoteroLibraryIndex(
          apiKey,
          library,
          delayMs,
          ({ scanned, total: known, changed: changedCount, mode: scanMode, notModified: unchanged }) => {
            if (unchanged) {
              $("#zoteroDetail").textContent = "Zotero returned HTTP 304 — no library changes since the last sync.";
              return;
            }
            setZoteroProgress(scanned, known || scanned || 1, `${scanned}${known ? ` / ${known}` : ""} items`);
            $("#zoteroDetail").textContent = scanMode === "incremental"
              ? `Downloaded ${changedCount} changed item(s) since the last sync.`
              : `Scanned ${scanned} library item(s)${known ? ` of ${known}` : ""}.`;
          }
        );
        for (const group of entriesByRun) {
          for (const entry of group.entries) {
            if (entry.key) continue;
            const found = (entry.doi && byDoi.get(entry.doi)) || (entry.titleKey && byTitle?.get(entry.titleKey)) || null;
            if (!found?.key) continue;
            entry.key = found.key;
            entry.existing = true;
            entry.scanned = found;
            entry.source = "library";
            entry.collections = Array.isArray(found.collections) ? [...found.collections] : [];
            entry.version = Number.isFinite(found.version) ? found.version : null;
          }
        }
      }

      const pendingRows = [];
      const flushRows = async () => {
        if (!pendingRows.length) return;
        const rows = pendingRows.splice(0);
        storedRows += await SciSpaceDB.saveZoteroItems(rows);
      };
      let processed = 0;
      const markProcessed = () => {
        processed += 1;
        setZoteroProgress(processed, totalPapers, `${processed} / ${totalPapers}`);
      };

      // Existing items: add each to the run collection unless membership is
      // already known. POST /collections/{key}/items does not touch metadata.
      const addsByCollection = new Map();
      for (const group of entriesByRun) {
        for (const entry of group.entries) {
          if (!entry.existing) continue;
          const summary = summaries.get(entry.run.id);
          if (entry.collections.includes(entry.collectionKey)) {
            summary.already += 1;
            pendingRows.push(zoteroItemRowForSave(library, entry, {
              collections: entry.collections,
              in_run_collection: true,
              version: entry.version
            }));
            markProcessed();
            continue;
          }
          if (!addsByCollection.has(entry.collectionKey)) addsByCollection.set(entry.collectionKey, new Map());
          const byKey = addsByCollection.get(entry.collectionKey);
          if (!byKey.has(entry.key)) byKey.set(entry.key, []);
          byKey.get(entry.key).push(entry);
        }
      }
      await flushRows();

      for (const [collectionKey, byKey] of addsByCollection) {
        const keys = [...byKey.keys()];
        for (let start = 0; start < keys.length; start += 50) {
          if (stopRequested) throw new QueueStopError();
          const chunk = keys.slice(start, start + 50);
          const chunkEntries = chunk.flatMap(key => byKey.get(key) || []);
          $("#zoteroStatus").textContent = "Adding existing Zotero items to collections…";
          $("#zoteroDetail").textContent = `Collection ${collectionKey} · ${Math.min(start + chunk.length, keys.length)} / ${keys.length}`;
          try {
            await zoteroAddItemsToCollection(apiKey, library, collectionKey, chunk, delayMs);
            for (const entry of chunkEntries) {
              entry.collections = [...new Set([...entry.collections, collectionKey])];
              summaries.get(entry.run.id).linked += 1;
              pendingRows.push(zoteroItemRowForSave(library, entry, {
                collections: entry.collections,
                in_run_collection: true,
                version: entry.version
              }));
              markProcessed();
            }
            await flushRows();
          } catch (error) {
            if (error instanceof QueueStopError) throw error;
            for (const entry of chunkEntries) {
              const summary = summaries.get(entry.run.id);
              entry.failed = true;
              entry.error = error.message;
              summary.failed += 1;
              if (!summary.last_error) summary.last_error = error.message;
              if (entry.source === "library" && entry.scanned?.key) {
                pendingRows.push(zoteroItemRowForSave(library, entry, {
                  collections: entry.collections,
                  in_run_collection: false,
                  version: entry.version
                }));
              }
              markProcessed();
            }
            await flushRows();
            if (error instanceof ZoteroApiError && (error.status === 401 || error.status === 403)) throw error;
          }
        }
      }

      // New items: dedupe by DOI (or unique_id when there is no DOI) across
      // every selected run, then create one Zotero item per distinct paper.
      const newGroups = new Map();
      for (const group of entriesByRun) {
        for (const entry of group.entries) {
          if (entry.existing) continue;
          const canonical = entry.doi ? `doi:${entry.doi}` : `uid:${entry.uniqueId}`;
          if (!newGroups.has(canonical)) {
            newGroups.set(canonical, { canonical, paper: entry.paper, entries: [], collectionKeys: new Set() });
          }
          const newGroup = newGroups.get(canonical);
          newGroup.entries.push(entry);
          if (entry.collectionKey) newGroup.collectionKeys.add(entry.collectionKey);
        }
      }
      const groupsToCreate = [...newGroups.values()];
      for (let start = 0; start < groupsToCreate.length; start += 50) {
        if (stopRequested) throw new QueueStopError();
        const chunk = groupsToCreate.slice(start, start + 50);
        const items = chunk.map(newGroup => buildZoteroItemForPaper(newGroup.paper, [...newGroup.collectionKeys]));
        $("#zoteroStatus").textContent = "Creating Zotero items…";
        $("#zoteroDetail").textContent = `${Math.min(start + chunk.length, groupsToCreate.length)} / ${groupsToCreate.length} new item(s)`;
        let res;
        try {
          res = await zoteroPostItems(apiKey, library, items, delayMs);
        } catch (error) {
          if (error instanceof QueueStopError) throw error;
          for (const newGroup of chunk) {
            for (const entry of newGroup.entries) {
              entry.failed = true;
              entry.error = error.message;
              const summary = summaries.get(entry.run.id);
              summary.failed += 1;
              if (!summary.last_error) summary.last_error = error.message;
              markProcessed();
            }
          }
          if (error instanceof ZoteroApiError && (error.status === 401 || error.status === 403)) throw error;
          continue;
        }
        for (let index = 0; index < chunk.length; index += 1) {
          const newGroup = chunk[index];
          const outcome = zoteroWriteOutcome(res.data, index);
          if (!outcome.ok) {
            for (const entry of newGroup.entries) {
              entry.failed = true;
              entry.error = outcome.message;
              const summary = summaries.get(entry.run.id);
              summary.failed += 1;
              if (!summary.last_error) summary.last_error = outcome.message;
              markProcessed();
            }
            continue;
          }
          const item = items[index];
          const createdCollections = Array.isArray(outcome.data?.collections)
            ? [...outcome.data.collections]
            : [...newGroup.collectionKeys];
          for (const entry of newGroup.entries) {
            entry.key = outcome.key;
            entry.version = outcome.version;
            entry.collections = [...new Set([...createdCollections, entry.collectionKey].filter(Boolean))];
            summaries.get(entry.run.id).created += 1;
            pendingRows.push(zoteroItemRowForSave(library, entry, {
              key: outcome.key,
              version: outcome.version,
              collections: entry.collections,
              in_run_collection: true,
              item_type: item.itemType
            }));
            markProcessed();
          }
          await flushRows();
        }
      }
      await flushRows();

      const allSummaries = entriesByRun.map(group => group.summary);
      renderZoteroRunSummary(allSummaries);
      const totals = allSummaries.reduce((acc, summary) => {
        acc.created += summary.created;
        acc.linked += summary.linked;
        acc.already += summary.already;
        acc.failed += summary.failed;
        return acc;
      }, { created: 0, linked: 0, already: 0, failed: 0 });
      setZoteroProgress(totalPapers, totalPapers, `${totalPapers} / ${totalPapers}`);
      const firstError = allSummaries.find(summary => summary.last_error)?.last_error || null;
      if (totals.failed) {
        $("#zoteroStatus").textContent = `Save incomplete: ${totals.created} created, ${totals.linked} added to collection, ${totals.already} already present, ${totals.failed} failed.`;
        $("#zoteroDetail").textContent = `${zoteroLibraryRef(library)} · ${firstError || "Zotero rejected at least one write."}`;
        showToast(`Zotero save had ${totals.failed} failure(s): ${firstError || "see Zotero detail"}`, true);
      } else {
        $("#zoteroStatus").textContent = `Save complete: ${totals.created} created, ${totals.linked} added to collection, ${totals.already} already present.`;
        $("#zoteroDetail").textContent = `${zoteroLibraryRef(library)} · ${runs.length} run(s) · ${storedRows} zoteroItems row(s) stored.`;
        showToast(`Zotero save complete: ${totals.created} created, ${totals.linked} linked.`);
      }
    } catch (error) {
      if (summaries.size) renderZoteroRunSummary([...summaries.values()]);
      if (error instanceof QueueStopError || stopRequested) {
        $("#zoteroStatus").textContent = "Save stopped by user.";
        $("#zoteroDetail").textContent = "Completed items remain stored in zoteroItems.";
      } else {
        $("#zoteroStatus").textContent = "Save failed.";
        $("#zoteroDetail").textContent = error.message;
        showToast(error.message, true);
      }
    } finally {
      setTaskRunning(false);
      await refreshZoteroPanel();
    }
  }

  function noteTimestamp(value) {
    const date = new Date(value || "");
    if (Number.isNaN(date.getTime())) return "";
    const pad = number => String(number).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  // One stable token per [run, five papers] block. It is written into the note
  // body so a later sync can recognise the note in Zotero even when its item
  // key was never persisted locally.
  function insightNoteMarker(record) {
    const ids = Array.isArray(record?.paper_unique_ids) ? record.paper_unique_ids.map(String) : [];
    const material = `${record?.run_id ?? ""}\u0000${ids.join("\u0000")}`;
    let hashA = 0x811c9dc5;
    let hashB = 0x01000193;
    for (let index = 0; index < material.length; index += 1) {
      const code = material.charCodeAt(index);
      hashA = Math.imul(hashA ^ code, 0x01000193) >>> 0;
      hashB = Math.imul(hashB ^ code, 0x000001b3) >>> 0;
    }
    return `scispaceinsight${hashA.toString(16).padStart(8, "0")}${hashB.toString(16).padStart(8, "0")}`;
  }

  function buildZoteroNoteHtml(record, paperById, citations) {
    const insightHtml = formatInsightText(record.global_insight || "", citations).replace(/\n/g, "<br>");
    const itemsHtml = (Array.isArray(record.paper_unique_ids) ? record.paper_unique_ids : []).map(uniqueId => {
      const paper = paperById.get(uniqueId) || null;
      const title = paper?.title || `Paper ${uniqueId}`;
      const slug = paper?.full_slug;
      const scispaceUrl = typeof paper?.scispace_url === "string" && /^https:\/\/scispace\.com\//i.test(paper.scispace_url)
        ? paper.scispace_url
        : (typeof slug === "string" && /^[A-Za-z0-9._-]+$/.test(slug) ? `https://scispace.com/papers/${slug}` : null);
      const titleHtml = scispaceUrl
        ? `<a href="${escapeHtml(scispaceUrl)}">${escapeHtml(title)}</a>`
        : escapeHtml(title);
      const doiText = paper?.doi ? ` — DOI: ${escapeHtml(paper.doi)}` : "";
      const citationNumbers = Object.keys(citations && typeof citations === "object" ? citations : {})
        .filter(number => citations[number]?.unique_id === uniqueId)
        .sort((a, b) => Number(a) - Number(b));
      const markers = citationNumbers.length
        ? ` ${citationNumbers.map(number => `[^${number}]`).join(" ")}`
        : "";
      return `<li>${titleHtml}${doiText}${markers}</li>`;
    }).join("");
    const generated = record.fetched_at ? new Date(record.fetched_at).toLocaleString() : "";
    const stamp = noteTimestamp(record.fetched_at || record.updated_at);
    const marker = insightNoteMarker(record);
    return `<h2>Global insight: ${escapeHtml(record.query || "")}${stamp ? ` — ${escapeHtml(stamp)}` : ""}</h2>` +
      `<p><strong>Question:</strong> ${escapeHtml(record.query || "")}</p>` +
      `<div>${insightHtml}</div>` +
      `<h3>Papers</h3><ol>${itemsHtml}</ol>` +
      `<p><em>Generated from SciSpace global insight${generated ? ` · ${escapeHtml(generated)}` : ""} · ${marker}</em></p>`;
  }

  // Resolves item keys for the five picked papers from zoteroItems. If any
  // key is missing, scans the library once (DOI first, title + year fallback)
  // and stores the found keys before returning.
  async function resolveZoteroItemKeysForSelectedPapers(apiKey, library, papers, run, delayMs) {
    const rows = await SciSpaceDB.getZoteroItemsByLibrary(library.id);
    const byUniqueId = new Map();
    const byDoi = new Map();
    for (const row of rows) {
      if (row?.unique_id) byUniqueId.set(row.unique_id, row);
      if (row?.doi) byDoi.set(SciSpaceDB.normalizeZoteroDoi(row.doi), row);
    }
    const found = new Map();
    const missing = [];
    for (const paper of papers) {
      const doi = SciSpaceDB.normalizeZoteroDoi(paper?.doi);
      const row = byUniqueId.get(paper.unique_id) || (doi ? byDoi.get(doi) : null);
      if (row?.key) found.set(paper.unique_id, row.key);
      else missing.push(paper);
    }
    if (!missing.length) return found;

    $("#zoteroStatus").textContent = `Looking up ${missing.length} item key(s) in ${library.name}…`;
    $("#zoteroDetail").textContent = "Using the stored library version; only changed items are downloaded.";
    const { byDoi: libraryByDoi, byTitle } = await syncZoteroLibraryIndex(
      apiKey,
      library,
      delayMs,
      ({ scanned, total: known, changed: changedCount, mode: scanMode, notModified: unchanged }) => {
        if (unchanged) {
          $("#zoteroDetail").textContent = "Zotero returned HTTP 304 — no library changes since the last sync.";
          return;
        }
        setZoteroProgress(scanned, known || scanned || 1, `${scanned}${known ? ` / ${known}` : ""} items`);
        $("#zoteroDetail").textContent = scanMode === "incremental"
          ? `Downloaded ${changedCount} changed item(s) since the last sync.`
          : `Scanned ${scanned} library item(s)${known ? ` of ${known}` : ""}.`;
      }
    );
    const collection = await SciSpaceDB.getZoteroCollection(library.id, run.id);
    const fetchedAt = new Date().toISOString();
    for (const paper of missing) {
      const doi = SciSpaceDB.normalizeZoteroDoi(paper?.doi);
      const titleKey = zoteroTitleKey(paper?.title, paper?.date);
      const item = (doi && libraryByDoi.get(doi)) || (titleKey && byTitle?.get(titleKey)) || null;
      if (!item?.key) continue;
      found.set(paper.unique_id, item.key);
      const inRunCollection = Boolean(collection && item.collections.includes(collection.collection_key));
      await SciSpaceDB.saveZoteroItems([{
        library_id: library.id,
        library_group_id: library.group_id,
        run_id: run.id,
        unique_id: paper.unique_id,
        doi: doi || null,
        key: item.key,
        version: item.version ?? null,
        title: paper.title || item.title || null,
        item_type: item.item_type || null,
        collections: item.collections,
        collection_key: collection?.collection_key || null,
        in_run_collection: inRunCollection,
        fetched_at: fetchedAt
      }]);
    }
    return found;
  }

  async function fetchGlobalInsightToZoteroNote() {
    if (taskRunning) return;
    const runId = $("#noteRunSelect")?.value;
    const run = runsCache.find(item => item.id === runId) || (runId ? await SciSpaceDB.getSearchRun(runId) : null);
    if (!run) return showToast("Select a search run for the insight first.", true);
    const checked = $$(".note-paper-check").filter(input => input.checked);
    const ids = checked.map(input => input.value).filter(Boolean);
    if (ids.length !== 5) return showToast("Pick exactly five papers for one global insight.", true);
    if (new Set(ids).size !== ids.length) return showToast("Pick five distinct papers.", true);

    const papers = await SciSpaceDB.getPapersByIds(ids);
    const paperById = new Map((Array.isArray(papers) ? papers : []).map(paper => [paper.unique_id, paper]));
    const orderedPapers = ids.map(uniqueId => paperById.get(uniqueId) || {
      unique_id: uniqueId,
      title: `Paper ${uniqueId}`,
      full_slug: null,
      doi: null
    });
    const entityFullSlugs = orderedPapers.map(paper => paper?.full_slug || null).filter(Boolean);
    if (!entityFullSlugs.length) {
      return showToast("None of the selected papers has a full_slug; re-run the search to store paper slugs.", true);
    }

    const shouldLink = Boolean($("#noteLinkZotero")?.checked);
    let apiKey = null;
    let library = null;
    if (shouldLink) {
      apiKey = await SciSpaceDB.getZoteroApiKey();
      if (!apiKey) return showToast("Save your Zotero API key first.", true);
      library = selectedZoteroLibrary();
      if (!library) return showToast("Choose a writable Zotero group first.", true);
    }

    try {
      await getActiveSciSpaceTab();
    } catch (error) {
      setBadge("SciSpace tab required", "error");
      return showToast(error.message, true);
    }

    const delayMs = safeDelay($("#noteInsightDelay"));
    const zoteroDelayMs = safeDelay($("#zoteroDelay"));
    setTaskRunning(true);
    stopRequested = false;
    clearZoteroSummary();
    let batchRecord = null;
    try {
      let itemKeys = new Map();
      if (shouldLink) {
        setZoteroProgress(0, 5, "0 / 5");
        itemKeys = await resolveZoteroItemKeysForSelectedPapers(apiKey, library, orderedPapers, run, zoteroDelayMs);
        if (!itemKeys.size) {
          throw new Error("None of the selected papers has a Zotero item key — save the papers to Zotero first.");
        }
      }

      const payload = {
        search_term: String(run.query || "").trim(),
        entity_full_slugs: entityFullSlugs,
        language: run.language || "en",
        entity_type: "PAPER",
        model_variant: run.model_variant || "V1",
        settings: { citation_style: "apa", answer_format: "bulleted" }
      };
      $("#zoteroStatus").textContent = `Global insight: ${shortQuery(run.query, 48)}`;
      $("#zoteroDetail").textContent = `Summarising ${entityFullSlugs.length} selected paper(s) with SciSpace global insight.`;
      setZoteroProgress(1, shouldLink ? 5 : 2, `1 / ${shouldLink ? 5 : 2}`);
      const response = await insightPacedRequest(
        payload,
        delayMs,
        { value: 0 },
        $("#zoteroStatus"),
        $("#zoteroDetail")
      );
      const recordBase = SciSpaceDB.buildGlobalInsightRecord(run, {
        ids,
        entity_full_slugs: entityFullSlugs,
        response
      });
      if (!recordBase.global_insight) throw new Error("SciSpace returned no global_insight text.");

      const id = SciSpaceDB.globalInsightBatchId(run.id, ids);
      const previous = await SciSpaceDB.getGlobalInsightBatch(id);
      const reusePreviousNote = !shouldLink ||
        !previous?.note_library_id ||
        String(previous.note_library_id) === String(library.id);
      batchRecord = {
        ...recordBase,
        id,
        paper_unique_ids: ids,
        entity_full_slugs: entityFullSlugs,
        created_at: previous?.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString(),
        note_key: reusePreviousNote ? (previous?.note_key || null) : null,
        note_version: reusePreviousNote ? (previous?.note_version ?? null) : null,
        note_library_id: reusePreviousNote ? (previous?.note_library_id ?? null) : null,
        linked_item_keys: reusePreviousNote && Array.isArray(previous?.linked_item_keys)
          ? [...previous.linked_item_keys]
          : [],
        note_updated_at: reusePreviousNote ? (previous?.note_updated_at ?? null) : null,
        note_error: null
      };
      await SciSpaceDB.saveGlobalInsightBatch(batchRecord);
      setZoteroProgress(shouldLink ? 2 : 2, shouldLink ? 5 : 2, `${shouldLink ? 2 : 2} / ${shouldLink ? 5 : 2}`);

      if (shouldLink) {
        const html = buildZoteroNoteHtml(batchRecord, paperById, batchRecord.citations || {});
        let noteKey = batchRecord.note_key;
        let noteVersion = batchRecord.note_version;
        let noteRelations = {};
        const paperUris = [...new Set(itemKeys.values())].map(key => zoteroRelationUri(library, key));

        if (noteKey) {
          $("#zoteroStatus").textContent = `Updating Zotero note ${noteKey}…`;
          const existingNote = await zoteroGetItem(apiKey, library, noteKey, zoteroDelayMs);
          if (!existingNote) throw new Error(`Zotero note ${noteKey} no longer exists.`);
          noteVersion = zoteroItemVersion(existingNote) ?? noteVersion;
          noteRelations = existingNote?.data?.relations || {};
          const merged = zoteroWithRelations(noteRelations, paperUris);
          const res = await zoteroPatchItem(
            apiKey,
            library,
            noteKey,
            noteVersion,
            { note: html, relations: merged.relations },
            zoteroDelayMs
          );
          noteVersion = res.version ?? noteVersion;
          noteRelations = merged.relations;
        } else {
          $("#zoteroStatus").textContent = "Creating standalone Zotero note…";
          const res = await zoteroPostItems(apiKey, library, [{
            itemType: "note",
            note: html,
            tags: [],
            collections: [],
            relations: {}
          }], zoteroDelayMs);
          const outcome = zoteroWriteOutcome(res.data, 0);
          if (!outcome.ok) {
            throw new ZoteroApiError(`Zotero rejected the note: ${outcome.message}`, null, res.data);
          }
          noteKey = outcome.key;
          noteVersion = outcome.version ?? res.version ?? null;
          noteRelations = {};
        }

        // Persist the note key before linking so a retry updates the same note.
        batchRecord = {
          ...batchRecord,
          note_key: noteKey,
          note_version: noteVersion,
          note_library_id: library.id,
          note_updated_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        await SciSpaceDB.saveGlobalInsightBatch(batchRecord);

        const linkedKeys = [];
        const totalLinks = itemKeys.size;
        for (const [, key] of itemKeys) {
          if (stopRequested) throw new QueueStopError();
          $("#zoteroStatus").textContent = `Linking Zotero note to papers (${linkedKeys.length + 1} / ${totalLinks})…`;
          $("#zoteroDetail").textContent = `Note ${noteKey} → item ${key}`;
          const paperItem = await zoteroGetItem(apiKey, library, key, zoteroDelayMs);
          if (!paperItem) throw new Error(`Zotero item ${key} was not found while linking the note.`);
          const version = zoteroItemVersion(paperItem);
          const merged = zoteroWithRelation(paperItem?.data?.relations || {}, zoteroRelationUri(library, noteKey));
          if (merged.changed) {
            await zoteroPatchItem(apiKey, library, key, version, { relations: merged.relations }, zoteroDelayMs);
          }
          linkedKeys.push(key);
          batchRecord = {
            ...batchRecord,
            linked_item_keys: [...new Set(linkedKeys)],
            note_updated_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          };
          await SciSpaceDB.saveGlobalInsightBatch(batchRecord);
          setZoteroProgress(2 + linkedKeys.length, 5, `${2 + linkedKeys.length} / 5`);
        }

        // Mirror the paper URIs onto the note for a bidirectional relation.
        if (paperUris.length) {
          let finalRelations = noteRelations;
          let finalVersion = noteVersion;
          const check = zoteroWithRelations(finalRelations, paperUris);
          if (check.changed) {
            if (!Number.isFinite(finalVersion)) {
              const freshNote = await zoteroGetItem(apiKey, library, noteKey, zoteroDelayMs);
              finalVersion = zoteroItemVersion(freshNote);
              finalRelations = freshNote?.data?.relations || {};
            }
            const merged = zoteroWithRelations(finalRelations, paperUris);
            const res = await zoteroPatchItem(
              apiKey,
              library,
              noteKey,
              finalVersion,
              { relations: merged.relations },
              zoteroDelayMs
            );
            finalVersion = res.version ?? finalVersion;
          }
          noteVersion = finalVersion;
        }

        batchRecord = {
          ...batchRecord,
          note_key: noteKey,
          note_version: noteVersion,
          note_library_id: library.id,
          linked_item_keys: [...new Set(linkedKeys)],
          note_updated_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          note_error: null
        };
        await SciSpaceDB.saveGlobalInsightBatch(batchRecord);
        setZoteroProgress(5, 5, "5 / 5");
        const missingCount = ids.length - linkedKeys.length;
        $("#zoteroStatus").textContent = `Insight note complete: Zotero note ${noteKey} linked to ${linkedKeys.length} paper(s).`;
        $("#zoteroDetail").textContent = `${shortQuery(run.query, 48)} · insight stored in globalInsightBatches${missingCount ? ` · ${missingCount} selected paper(s) had no Zotero item key` : ""}.`;
        showToast(`Global insight saved; Zotero note ${noteKey} linked to ${linkedKeys.length} paper(s).`);
      } else {
        setZoteroProgress(2, 2, "2 / 2");
        $("#zoteroStatus").textContent = "Insight note complete: insight saved, Zotero note skipped.";
        $("#zoteroDetail").textContent = `${ids.length} selected paper(s) stored in globalInsightBatches.`;
        showToast("Global insight saved to IndexedDB (Zotero note skipped).");
      }
    } catch (error) {
      if (batchRecord && shouldLink && !(error instanceof QueueStopError)) {
        batchRecord = { ...batchRecord, note_error: error.message, updated_at: new Date().toISOString() };
        try { await SciSpaceDB.saveGlobalInsightBatch(batchRecord); } catch { /* keep original error */ }
      }
      if (error instanceof QueueStopError || stopRequested) {
        $("#zoteroStatus").textContent = "Insight note stopped by user.";
        $("#zoteroDetail").textContent = "Completed insight and Zotero note key remain stored.";
      } else {
        $("#zoteroStatus").textContent = "Insight note failed.";
        $("#zoteroDetail").textContent = error.message;
        showToast(error.message, true);
      }
    } finally {
      setTaskRunning(false);
      await refreshZoteroPanel();
    }
  }

  // Finds a note created by this extension in the given library by the
  // marker embedded in its body. qmode=everything makes Zotero search note
  // text, not just titles.
  async function findZoteroNoteByMarker(apiKey, library, marker, delayMs) {
    const res = await zoteroRequest(
      apiKey,
      `${zoteroLibraryPath(library)}/items?itemType=note&limit=25&qmode=everything&q=${encodeURIComponent(marker)}`,
      { delayMs }
    );
    const rows = Array.isArray(res.data) ? res.data : [];
    return rows.find(item => item?.key && String(item.data?.note || "").includes(marker)) || null;
  }

  // Creates or updates the standalone note for one stored insight block and
  // returns the Zotero key/version so the caller can persist them. An existing
  // note is reused via the stored key first, then via the body marker.
  async function syncOneInsightNote(apiKey, library, record, paperById, itemKeyByUniqueId, delayMs, onStatus) {
    const html = buildZoteroNoteHtml(record, paperById, record.citations && typeof record.citations === "object" ? record.citations : {});
    const marker = insightNoteMarker(record);
    const paperKeys = [...new Set(
      (Array.isArray(record.paper_unique_ids) ? record.paper_unique_ids : [])
        .map(uniqueId => itemKeyByUniqueId.get(String(uniqueId)))
        .filter(Boolean)
    )];
    const paperUris = paperKeys.map(key => zoteroRelationUri(library, key));

    let noteKey = null;
    let noteVersion = null;
    let noteItem = null;

    if (record.note_key && (!record.note_library_id || String(record.note_library_id) === String(library.id))) {
      onStatus?.(`checking stored note ${record.note_key}…`);
      try {
        const item = await zoteroGetItem(apiKey, library, record.note_key, delayMs);
        if (item?.data?.itemType === "note") {
          noteKey = item.key || record.note_key;
          noteVersion = zoteroItemVersion(item);
          noteItem = item;
        }
      } catch (error) {
        if (!(error instanceof ZoteroApiError) || error.status !== 404) throw error;
      }
    }

    if (!noteKey) {
      onStatus?.(`searching ${library.name} for an existing note…`);
      noteItem = await findZoteroNoteByMarker(apiKey, library, marker, delayMs);
      if (noteItem) {
        noteKey = noteItem.key;
        noteVersion = zoteroItemVersion(noteItem);
      }
    }

    let created = false;
    if (noteKey) {
      const merged = zoteroWithRelations(noteItem?.data?.relations || {}, paperUris);
      const version = Number.isFinite(noteVersion) ? noteVersion : zoteroItemVersion(noteItem);
      const res = await zoteroPatchItem(apiKey, library, noteKey, version, { note: html, relations: merged.relations }, delayMs);
      noteVersion = res.version ?? noteVersion;
    } else {
      onStatus?.("creating a new Zotero note…");
      const res = await zoteroPostItems(apiKey, library, [{
        itemType: "note",
        note: html,
        tags: [],
        collections: [],
        relations: zoteroWithRelations({}, paperUris).relations
      }], delayMs);
      const outcome = zoteroWriteOutcome(res.data, 0);
      if (!outcome.ok) {
        throw new ZoteroApiError(`Zotero rejected the note: ${outcome.message}`, null, res.data);
      }
      noteKey = outcome.key;
      noteVersion = outcome.version ?? res.version ?? null;
      created = true;
    }

    return { noteKey, noteVersion, created, linkedItemKeys: paperKeys };
  }

  // Syncs every stored insight block (both object stores) into the selected
  // Zotero library: one note per block, reused when already present, with the
  // resulting note key saved back into IndexedDB.
  async function syncAllInsightsToZoteroNotes() {
    if (taskRunning) return;
    const apiKey = await SciSpaceDB.getZoteroApiKey();
    if (!apiKey) return showToast("Save your Zotero API key first.", true);
    const library = selectedZoteroLibrary();
    if (!library) return showToast("Choose a writable Zotero library first.", true);

    const [legacyRows, batches, storedItemRows] = await Promise.all([
      SciSpaceDB.getAllFromStore("globalInsights"),
      SciSpaceDB.getGlobalInsightBatches(),
      SciSpaceDB.getZoteroItemsByLibrary(library.id)
    ]);

    // One note per [run, five papers] block. globalInsightBatches holds every
    // block and carries the Zotero fields, so it wins over the legacy
    // globalInsights row (papers 1–5 of a run) for the same block.
    const recordsByBlock = new Map();
    const legacyByBlock = new Map();
    const addRecord = (row, isLegacy) => {
      const ids = Array.isArray(row?.paper_unique_ids) ? row.paper_unique_ids.map(String) : [];
      if (!row?.run_id || !ids.length || !String(row.global_insight || "").trim()) return;
      const blockKey = `${row.run_id}|${JSON.stringify(ids)}`;
      const merged = { ...row, paper_unique_ids: ids, id: SciSpaceDB.globalInsightBatchId(row.run_id, ids) };
      if (isLegacy) {
        legacyByBlock.set(blockKey, row);
        if (!recordsByBlock.has(blockKey)) recordsByBlock.set(blockKey, merged);
      } else {
        recordsByBlock.set(blockKey, merged);
      }
    };
    for (const row of Array.isArray(legacyRows) ? legacyRows : []) addRecord(row, true);
    for (const row of Array.isArray(batches) ? batches : []) addRecord(row, false);

    const records = [...recordsByBlock.values()]
      .sort((a, b) => String(a.fetched_at || "").localeCompare(String(b.fetched_at || "")));
    if (!records.length) return showToast("No stored global insight text to sync yet.", true);

    const paperIds = [...new Set(records.flatMap(record => record.paper_unique_ids))];
    const papers = await SciSpaceDB.getPapersByIds(paperIds);
    const paperById = new Map((Array.isArray(papers) ? papers : []).map(paper => [paper.unique_id, paper]));
    const itemKeyByUniqueId = new Map(
      (Array.isArray(storedItemRows) ? storedItemRows : [])
        .filter(row => row?.unique_id && row?.key)
        .map(row => [String(row.unique_id), String(row.key)])
    );

    const delayMs = safeDelay($("#zoteroDelay"));
    setTaskRunning(true);
    stopRequested = false;
    let created = 0;
    let updated = 0;
    let failed = 0;

    try {
      for (let index = 0; index < records.length; index += 1) {
        if (stopRequested) throw new QueueStopError();
        const record = records[index];
        const label = `${shortQuery(record.query || "", 42)} · ${insightBlockLabel(record)}`;
        setZoteroProgress(index, records.length, `${index} / ${records.length}`);
        $("#zoteroStatus").textContent = `Syncing insight ${index + 1} / ${records.length}: ${label}`;
        try {
          const result = await syncOneInsightNote(
            apiKey,
            library,
            record,
            paperById,
            itemKeyByUniqueId,
            delayMs,
            detail => { $("#zoteroDetail").textContent = `${label} — ${detail}`; }
          );
          const now = new Date().toISOString();
          const blockKey = `${record.run_id}|${JSON.stringify(record.paper_unique_ids)}`;
          await SciSpaceDB.saveGlobalInsightBatch({
            ...record,
            id: SciSpaceDB.globalInsightBatchId(record.run_id, record.paper_unique_ids),
            note_key: result.noteKey,
            note_version: result.noteVersion,
            note_library_id: library.id,
            linked_item_keys: result.linkedItemKeys,
            note_updated_at: now,
            updated_at: now,
            note_error: null
          });
          const legacyRow = legacyByBlock.get(blockKey);
          if (legacyRow) {
            await SciSpaceDB.saveGlobalInsight({
              ...legacyRow,
              note_key: result.noteKey,
              note_version: result.noteVersion,
              note_library_id: library.id,
              linked_item_keys: result.linkedItemKeys,
              note_updated_at: now,
              note_error: null
            });
          }
          if (result.created) created += 1;
          else updated += 1;
          $("#zoteroDetail").textContent = `${label} → note ${result.noteKey} ${result.created ? "created" : "updated"} with ${result.linkedItemKeys.length} paper link(s).`;
        } catch (error) {
          if (error instanceof QueueStopError) throw error;
          if (error instanceof ZoteroApiError && (error.status === 401 || error.status === 403)) throw error;
          failed += 1;
          try {
            await SciSpaceDB.saveGlobalInsightBatch({
              ...record,
              id: SciSpaceDB.globalInsightBatchId(record.run_id, record.paper_unique_ids),
              note_error: error.message,
              note_library_id: library.id,
              updated_at: new Date().toISOString()
            });
          } catch { /* keep the sync running after a storage hiccup */ }
          $("#zoteroDetail").textContent = `${label}: ${error.message}`;
        }
        setZoteroProgress(index + 1, records.length, `${index + 1} / ${records.length}`);
      }

      $("#zoteroStatus").textContent = `Insight sync finished: ${records.length} block(s) processed.`;
      $("#zoteroDetail").textContent = `${zoteroLibraryRef(library)}: ${created} note(s) created, ${updated} updated${failed ? `, ${failed} failed` : ""}.`;
      showToast(`Synced ${records.length} insight note(s) into ${library.name} (${created} new, ${updated} updated${failed ? `, ${failed} failed` : ""}).`, failed > 0);
    } catch (error) {
      if (error instanceof QueueStopError || stopRequested) {
        $("#zoteroStatus").textContent = "Insight sync stopped by user.";
        $("#zoteroDetail").textContent = "Completed notes and their keys remain stored.";
      } else {
        $("#zoteroStatus").textContent = "Insight sync failed.";
        $("#zoteroDetail").textContent = error.message;
        showToast(error.message, true);
      }
    } finally {
      setTaskRunning(false);
      await refreshZoteroPanel();
    }
  }

  // ---------------------------------------------------------------------------
  // Database tab
  // ---------------------------------------------------------------------------

  function formatDate(value) {
    if (!value) return "Unknown date";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[char]);
  }

  async function refreshDatabase() {
    try {
      const counts = await SciSpaceDB.getCounts();
      $("#countPapers").textContent = counts.papers.toLocaleString();
      $("#countAuthors").textContent = counts.authors.toLocaleString();
      $("#countRuns").textContent = counts.searchRuns.toLocaleString();
      $("#countColumns").textContent = counts.columnData.toLocaleString();
      const runs = await loadRuns();
      renderRecentRuns(runs);
      renderRunOptions(runs);
      await refreshInsightPanel();
      await refreshZoteroPanel();
      $("#dbStatus").textContent = "IndexedDB ready";
    } catch (error) {
      $("#dbStatus").textContent = "Database error";
      showToast(error.message, true);
    }
  }

  async function exportDatabase() {
    try {
      const backup = await SciSpaceDB.exportBackup();
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      anchor.href = url;
      anchor.download = `scispace-research-collector.${stamp}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast("Database backup exported.");
    } catch (error) {
      showToast(`Export failed: ${error.message}`, true);
    }
  }

  async function importDatabase() {
    const file = $("#importFile").files?.[0];
    if (!file) return showToast("Choose a JSON backup file first.", true);

    try {
      const text = await file.text();
      const backup = JSON.parse(text);
      const replace = $("#replaceOnImport").checked;
      if (replace && !confirm("Replace all existing local records with this backup? This cannot be undone.")) return;
      await SciSpaceDB.importBackup(backup, replace);
      await refreshDatabase();
      showToast(replace ? "Database restored from backup." : "Backup merged into the local database.");
      $("#importFile").value = "";
      $("#importBackup").disabled = true;
    } catch (error) {
      showToast(`Import failed: ${error.message}`, true);
    }
  }

  async function clearDatabase() {
    if (!confirm("Delete all papers, authors, search runs, vector pages, column values, and Zotero links from this browser profile? The Zotero API key is also removed.")) return;
    try {
      await SciSpaceDB.clearAll();
      await refreshDatabase();
      showToast("Local database cleared.");
    } catch (error) {
      showToast(`Could not clear database: ${error.message}`, true);
    }
  }

  async function init() {
    renderColumnChecklist();

    $$(".tab-button").forEach(button => button.addEventListener("click", () => setTab(button.dataset.tab)));
    $("#columnRunSelect").addEventListener("change", applySelectedRun);
    $("#startCrawl").addEventListener("click", () => runVectorCrawl());
    $("#fetchColumns").addEventListener("click", runColumnFetch);
    $("#stopTask").addEventListener("click", requestStop);
    $("#columnStrategy").addEventListener("change", updateColumnStrategyHint);
    $("#recentRuns").addEventListener("click", event => {
      const button = event.target.closest(".run-rerun");
      if (button && !button.disabled) void rerunSearch(button.dataset.runId);
    });
    $("#selectAllColumns").addEventListener("click", () => {
      $$("#columnChecklist input").forEach(input => { input.checked = true; });
      updateColumnSelectionCount();
    });
    $("#selectNoColumns").addEventListener("click", () => {
      $$("#columnChecklist input").forEach(input => { input.checked = false; });
      updateColumnSelectionCount();
    });
    $("#refreshDatabase").addEventListener("click", refreshDatabase);
    $("#scanCoreQueue").addEventListener("click", scanCoreQueue);
    $("#runCoreQueue").addEventListener("click", runCoreQueue);
    $("#insightRunSelect").addEventListener("change", applyInsightRunSelection);
    $("#fetchInsight").addEventListener("click", () => void fetchInsightSelected());
    $("#fetchInsightBlocks").addEventListener("click", () => void fetchAllInsightBlocks());
    $("#fetchMissingInsights").addEventListener("click", () => void fetchMissingInsights());
    $("#refreshInsights").addEventListener("click", () => void refreshInsightPanel());
    $("#saveZoteroKey").addEventListener("click", () => void saveZoteroApiKeyFromInput());
    $("#clearZoteroKey").addEventListener("click", () => void clearZoteroKey());
    $("#findZoteroGroups").addEventListener("click", () => void findWritableGroups());
    $("#zoteroLibrarySelect").addEventListener("change", () => {
      updateZoteroLibraryDetail();
      void renderNotePaperPicker();
    });
    $("#zoteroRunSelect").addEventListener("change", () => void renderZoteroRunDois());
    $("#zoteroAllRuns").addEventListener("change", () => {
      syncZoteroRunSelectState();
      void renderZoteroRunDois();
    });
    $("#copyZoteroDois").addEventListener("click", () => void copyZoteroDois(false));
    $("#copyZoteroDoiLines").addEventListener("click", () => void copyZoteroDois(true));
    $("#zoteroDelay").addEventListener("change", () => safeDelay($("#zoteroDelay")));
    $("#refreshZotero").addEventListener("click", () => void refreshZoteroPanel());
    $("#zoteroEnsureCollections").addEventListener("click", () => void ensureZoteroCollections());
    $("#zoteroCheckDois").addEventListener("click", () => void checkZoteroDois());
    $("#zoteroFetchKeys").addEventListener("click", () => void fetchZoteroItemKeys());
    $("#zoteroSavePapers").addEventListener("click", () => void saveZoteroPapers());
    $("#noteRunSelect").addEventListener("change", () => void renderNotePaperPicker());
    $("#noteFilterRun").addEventListener("change", () => renderZoteroNoteList(zoteroBatchesCache));
    $("#notePaperList").addEventListener("change", event => {
      const input = event.target.closest(".note-paper-check");
      if (!input) return;
      if ($$(".note-paper-check").filter(box => box.checked).length > 5) {
        input.checked = false;
        showToast("Pick at most five papers for one global insight.", true);
      }
      updateNoteSelectedCount();
    });
    $$(".note-pick").forEach(button => button.addEventListener("click", () => {
      if (taskRunning) return;
      const start = Number.parseInt(button.dataset.noteStart, 10) || 0;
      $$(".note-paper-check").forEach(input => {
        const index = Number.parseInt(input.dataset.index, 10);
        input.checked = index >= start && index < start + 5;
      });
      updateNoteSelectedCount();
    }));
    $("#noteInsightDelay").addEventListener("change", () => safeDelay($("#noteInsightDelay")));
    $("#fetchNoteInsight").addEventListener("click", () => void fetchGlobalInsightToZoteroNote());
    $("#syncAllInsightNotes").addEventListener("click", () => void syncAllInsightsToZoteroNotes());
    $("#stopZoteroTask").addEventListener("click", requestStop);
    $("#exportBackup").addEventListener("click", exportDatabase);
    $("#importFile").addEventListener("change", () => { $("#importBackup").disabled = !$("#importFile").files?.length; });
    $("#importBackup").addEventListener("click", importDatabase);
    $("#clearDatabase").addEventListener("click", clearDatabase);

    updateColumnStrategyHint();
    renderCoreQueue();

    try {
      await refreshDatabase();
      const tab = await getActiveSciSpaceTab();
      setBadge("SciSpace connected", "success");
      if (tab.status !== "complete") {
        $("#crawlStatus").textContent = "SciSpace tab is still loading.";
      }
    } catch (error) {
      $("#dbStatus").textContent = "IndexedDB ready · SciSpace tab needed";
      setBadge("SciSpace tab required", "error");
      $("#crawlStatus").textContent = "Open or reload a SciSpace page to begin.";
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
