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

  let zoteroAbortController = null;
  let zoteroLastRequestAt = 0;
  let zoteroLibrariesCache = [];
  let zoteroCollectionsCache = [];
  let zoteroDoiRenderToken = 0;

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
    if (!insights.length) {
      container.innerHTML = '<p class="muted small">No global insight stored yet.</p>';
      return;
    }
    const sorted = [...insights].sort((a, b) => String(b.fetched_at || "").localeCompare(String(a.fetched_at || "")));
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
      return `
        <article class="insight-card">
          <div class="run-query" title="${escapeHtml(record.query)}"><h1>${escapeHtml(record.query)}</h1></div>
          <div class="run-meta">
            <span>${Array.isArray(record.paper_unique_ids) ? record.paper_unique_ids.length : 0} paper(s) requested · ${numbers.length} citation(s)</span>
            <span>${escapeHtml(formatDate(record.fetched_at))}</span>
          </div>
          <div class="insight-text">${formatInsightText(record.global_insight, citations)}</div>
          ${citationLines ? `<div class="insight-citations">${citationLines}</div>` : ""}
        </article>
      `;
    }).join("");
  }

  async function refreshInsightPanel() {
    try {
      const [insights, runs] = await Promise.all([
        SciSpaceDB.getAllFromStore("globalInsights"),
        loadRuns()
      ]);
      renderInsightRunOptions(runs);
      const citedIds = new Set();
      insights.forEach(row => {
        Object.values(row?.citations || {}).forEach(citation => {
          if (citation?.unique_id) citedIds.add(citation.unique_id);
        });
      });
      const papers = await SciSpaceDB.getPapersByIds([...citedIds]);
      const paperById = new Map(papers.map(paper => [paper.unique_id, paper]));
      renderInsightList(insights, paperById);
      if (!insightRunning) {
        const hasRuns = runs.some(run => Array.isArray(run.unique_ids) && run.unique_ids.length);
        $("#fetchInsight").disabled = taskRunning || !hasRuns;
        $("#fetchMissingInsights").disabled = taskRunning || !hasRuns;
      }
    } catch (error) {
      $("#insightList").innerHTML = `<p class="muted small">Could not load global insights: ${escapeHtml(error.message)}</p>`;
    }
  }

  // Busy responses (429, 5xx, no response) wait one minute and retry; any
  // other error bubbles up so 4xx responses stop the batch.
  async function insightPacedRequest(payload, delayMs, counter) {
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
        $("#insightStatus").textContent = `SciSpace busy (${label}) — waiting 1 minute before retrying…`;
        $("#insightDetail").textContent = "Press Stop to cancel; the request retries automatically after the wait.";
        const continued = await sleepWhileRunning(CORE_BUSY_WAIT_MS);
        if (!continued) throw new QueueStopError();
        $("#insightStatus").textContent = "Resuming after the 1 minute wait…";
      }
    }
  }

  async function fetchGlobalInsightForRun(run, delayMs, counter) {
    const runIds = Array.isArray(run.unique_ids) && run.unique_ids.length
      ? run.unique_ids
      : await SciSpaceDB.getUniqueIdsForRun(run.id);
    const ids = runIds.slice(0, 5);
    if (!ids.length) throw new Error("This run has no papers yet; collect its search results first.");

    const papers = await SciSpaceDB.getPapersByIds(ids);
    const slugById = new Map(papers.map(paper => [paper.unique_id, paper.full_slug || null]));
    const entityFullSlugs = ids.map(uniqueId => slugById.get(uniqueId)).filter(Boolean);
    if (!entityFullSlugs.length) {
      throw new Error("None of the first five papers has a full_slug; re-run the search to store paper slugs.");
    }

    const payload = {
      search_term: String(run.query || "").trim(),
      entity_full_slugs: entityFullSlugs,
      language: run.language || "en",
      entity_type: "PAPER",
      model_variant: run.model_variant || "V1",
      settings: { citation_style: "apa", answer_format: "bulleted" }
    };

    $("#insightDetail").textContent = `Papers: ${entityFullSlugs.join(", ")}`;
    const response = await insightPacedRequest(payload, delayMs, counter);
    const record = SciSpaceDB.buildGlobalInsightRecord(run, { ids, entity_full_slugs: entityFullSlugs, response });
    if (!record.global_insight) throw new Error("SciSpace returned no global_insight text.");
    await SciSpaceDB.saveGlobalInsight(record);
    return record;
  }

  async function fetchInsightSelected() {
    if (taskRunning) return;
    const runId = $("#insightRunSelect").value;
    const run = runsCache.find(item => item.id === runId) || (runId ? await SciSpaceDB.getSearchRun(runId) : null);
    if (!run) return showToast("Select a search run first.", true);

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

    $("#insightProgress").max = 1;
    $("#insightProgress").value = 0;
    $("#insightProgressText").textContent = "0 / 1";
    $("#insightStatus").textContent = `Global insight: ${shortQuery(run.query, 48)}`;
    $("#insightDetail").textContent = "Summarising the first five papers of this run.";

    try {
      const record = await fetchGlobalInsightForRun(run, delayMs, { value: 0 });
      $("#insightProgress").value = 1;
      $("#insightProgressText").textContent = "1 / 1";
      $("#insightStatus").textContent = "Global insight saved.";
      $("#insightDetail").textContent = `${Object.keys(record.citations || {}).length} citation(s) recorded for ${record.paper_unique_ids.length} paper(s).`;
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

  async function fetchMissingInsights() {
    if (taskRunning) return;

    try {
      await getActiveSciSpaceTab();
    } catch (error) {
      setBadge("SciSpace tab required", "error");
      return showToast(error.message, true);
    }

    const delayMs = safeDelay($("#insightDelay"));
    const runs = await loadRuns();
    const storedRuns = new Set((await SciSpaceDB.getAllFromStore("globalInsights")).map(row => row.run_id));
    const pending = runs.filter(run => !storedRuns.has(run.id) && Array.isArray(run.unique_ids) && run.unique_ids.length);

    if (!pending.length) {
      $("#insightStatus").textContent = "Every saved run already has a global insight.";
      $("#insightDetail").textContent = "";
      return;
    }

    stopRequested = false;
    insightRunning = true;
    setTaskRunning(true);
    const counter = { value: 0 };
    let done = 0;
    let failure = null;

    $("#insightProgress").max = pending.length;
    $("#insightProgress").value = 0;
    $("#insightProgressText").textContent = `0 / ${pending.length}`;

    try {
      for (const run of pending) {
        if (stopRequested) break;
        $("#insightStatus").textContent = `Global insight ${done + 1} / ${pending.length}: ${shortQuery(run.query, 40)}`;
        $("#insightDetail").textContent = `Summarising the first ${Math.min(5, run.unique_ids.length)} of ${run.unique_ids.length} papers.`;
        await fetchGlobalInsightForRun(run, delayMs, counter);
        done += 1;
        $("#insightProgress").value = done;
        $("#insightProgressText").textContent = `${done} / ${pending.length}`;
      }
    } catch (error) {
      if (error instanceof QueueStopError || stopRequested) {
        // Stopped by user; completed runs stay saved.
      } else {
        failure = error;
      }
    }

    insightRunning = false;
    setTaskRunning(false);

    if (failure) {
      const status = Number.isInteger(failure.status) ? failure.status : null;
      $("#insightStatus").textContent = `Global insight batch terminated${status ? ` (HTTP ${status})` : ""}.`;
      $("#insightDetail").textContent = `${failure.message} · ${done} of ${pending.length} run(s) saved. Fix the SciSpace session, then run again.`;
      showToast(`Global insight terminated: ${failure.message}`, true);
    } else if (stopRequested) {
      $("#insightStatus").textContent = "Global insight batch stopped by user.";
      $("#insightDetail").textContent = `${done} of ${pending.length} run(s) saved.`;
      showToast("Global insight batch stopped.");
    } else {
      $("#insightStatus").textContent = `Global insight complete: ${done} run(s) saved.`;
      $("#insightDetail").textContent = "Each record stores only global_insight and its citation map.";
      showToast(`Global insight saved for ${done} run(s).`);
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

  // All Zotero traffic goes through here: API key + v3 headers, spacing between
  // requests, Retry-After/backoff on 429/503, and abort on Stop.
  async function zoteroRequest(apiKey, path, options = {}) {
    const delayMs = Number.isFinite(options.delayMs) ? options.delayMs : 0;
    const retryLimit = Number.isFinite(options.retryLimit) ? options.retryLimit : 5;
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
            ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
            ...(options.headers || {})
          },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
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

      const text = await response.text();
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch { data = null; }
      }

      if (!response.ok) {
        const detail = data?.message || data?.error || `HTTP ${response.status}`;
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
    return `/groups/${encodeURIComponent(String(library.group_id ?? library.id))}`;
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

  function findZoteroCollectionByName(collections, name) {
    const target = normalizeZoteroCollectionName(name);
    return collections.find(collection => {
      const data = collection?.data || {};
      if (data.parentCollection && data.parentCollection !== false) return false;
      return normalizeZoteroCollectionName(data.name) === target;
    }) || null;
  }

  // Maps DOI -> Zotero item info by paging an items/top endpoint (group library
  // or one collection). 100 items per request is the API maximum.
  async function scanZoteroDoiIndex(apiKey, itemsPath, delayMs, onProgress) {
    const byDoi = new Map();
    let start = 0;
    let scanned = 0;
    let total = null;
    for (;;) {
      if (stopRequested) throw new QueueStopError();
      const separator = itemsPath.includes("?") ? "&" : "?";
      const res = await zoteroRequest(
        apiKey,
        `${itemsPath}${separator}limit=${ZOTERO_PAGE_SIZE}&start=${start}`,
        { delayMs }
      );
      if (total === null && Number.isFinite(res.totalResults)) total = res.totalResults;
      const page = Array.isArray(res.data) ? res.data : [];
      for (const item of page) {
        if (!item || item.data?.deleted) continue;
        const doi = SciSpaceDB.normalizeZoteroDoi(item.data?.DOI);
        if (!doi || byDoi.has(doi)) continue;
        const version = Number.isFinite(item.version)
          ? item.version
          : (Number.isFinite(item.data?.version) ? item.data.version : null);
        byDoi.set(doi, {
          key: item.key,
          version,
          title: item.data?.title || null,
          item_type: item.data?.itemType || null,
          collections: Array.isArray(item.data?.collections) ? [...item.data.collections] : []
        });
      }
      scanned += page.length;
      start += page.length;
      const done = page.length < ZOTERO_PAGE_SIZE || (total !== null && start >= total);
      onProgress?.({ scanned, total, done });
      if (done || !page.length) break;
    }
    return { byDoi, scanned, total };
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
      input.placeholder = "Paste a Zotero API key with group library write access";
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
    detail.textContent = `Group ${library.group_id} · ${library.role} · libraryEditing: ${library.library_editing || "unknown"} · ${items}`;
  }

  function renderZoteroLibraries(libraries) {
    const select = $("#zoteroLibrarySelect");
    if (!select) return;
    const previous = select.value;
    if (!libraries.length) {
      select.innerHTML = '<option value="">No writable group stored — find groups first</option>';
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
      const bits = summary.kind === "fetch"
        ? [`${summary.mapped} / ${summary.total} DOI(s) mapped`, `${summary.stored} key row(s)`]
        : [`${summary.found} / ${summary.total} DOI(s) in library`, `${summary.missing} missing`];
      if (summary.in_collection !== null && summary.in_collection !== undefined) {
        bits.push(`${summary.in_collection} in collection`);
      }
      if (summary.missing_doi) bits.push(`${summary.missing_doi} paper(s) without DOI`);
      return `
        <article class="run-item">
          <div class="run-query" title="${escapeHtml(summary.query)}">${escapeHtml(shortQuery(summary.query, 90))}</div>
          <div class="run-meta">
            <span>${summary.kind === "fetch" ? "Item keys" : "Library check"} · ${escapeHtml(bits.join(" · "))}</span>
            <span title="Zotero collection key">${escapeHtml(summary.collection_key || "no collection")}</span>
          </div>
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

  async function refreshZoteroPanel() {
    try {
      const [apiKey, libraries, collections, items] = await Promise.all([
        SciSpaceDB.getZoteroApiKey(),
        SciSpaceDB.getZoteroLibraries(),
        SciSpaceDB.getZoteroCollections(),
        SciSpaceDB.getZoteroItems()
      ]);
      zoteroLibrariesCache = libraries;
      zoteroCollectionsCache = collections;
      updateZoteroKeyStatus(apiKey);
      renderZoteroLibraries(libraries);
      renderZoteroRunOptions(runsCache);
      renderZoteroCollectionList(collections);
      $("#countZoteroLibraries").textContent = libraries.length.toLocaleString();
      $("#countZoteroCollections").textContent = collections.length.toLocaleString();
      $("#countZoteroItems").textContent = items.length.toLocaleString();
      await renderZoteroRunDois();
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
          fetched_at: new Date().toISOString()
        });
      }

      await SciSpaceDB.replaceZoteroLibraries(writable);
      $("#zoteroStatus").textContent = `Writable groups: ${writable.length} of ${groups.length}.`;
      $("#zoteroDetail").textContent = writable.length
        ? writable.map(library => `${library.name} (${library.group_id}, ${library.role})`).join(" · ")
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
            headers: { "Zotero-Write-Token": crypto.randomUUID() },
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

      $("#zoteroStatus").textContent = `Scanning ${library.name} for DOIs…`;
      $("#zoteroDetail").textContent = "Reading top-level Zotero items, 100 per page.";
      setZoteroProgress(0, 1, "0 items");
      const { byDoi, scanned } = await scanZoteroDoiIndex(
        apiKey,
        `${zoteroLibraryPath(library)}/items/top`,
        delayMs,
        ({ scanned: count, total: known }) => {
          setZoteroProgress(count, known || count || 1, `${count}${known ? ` / ${known}` : ""} items`);
          $("#zoteroDetail").textContent = `Scanned ${count} library item(s)${known ? ` of ${known}` : ""}.`;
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
      $("#zoteroDetail").textContent = `${scanned} library item(s) scanned · ${summaries.length} run(s).`;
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

      // Fast path: a stored collection key lets us page just that collection.
      for (let index = 0; index < runData.length; index += 1) {
        if (stopRequested) throw new QueueStopError();
        const data = runData[index];
        let collection = await SciSpaceDB.getZoteroCollection(library.id, data.run.id);
        if (!collection) continue;
        $("#zoteroStatus").textContent = `Collection ${index + 1} of ${runData.length}`;
        $("#zoteroDetail").textContent = shortQuery(data.run.query, 80);
        let collectionIndex;
        try {
          collectionIndex = await scanZoteroDoiIndex(
            apiKey,
            `${zoteroLibraryPath(library)}/collections/${encodeURIComponent(collection.collection_key)}/items/top`,
            delayMs,
            ({ scanned, total }) => {
              $("#zoteroDetail").textContent = `${shortQuery(data.run.query, 60)} · scanned ${scanned}${total ? ` / ${total}` : ""} collection item(s)`;
            }
          );
        } catch (error) {
          if (error instanceof QueueStopError) throw error;
          if (error instanceof ZoteroApiError && error.status === 404) {
            const missingKey = collection.collection_key;
            await SciSpaceDB.deleteZoteroCollection(library.id, data.run.id);
            collection = null;
            $("#zoteroDetail").textContent = `Collection ${missingKey} no longer exists; falling back to a full library scan.`;
          } else {
            throw error;
          }
        }
        if (!collection) continue;
        for (const entry of data.dois) {
          if (itemByDoi.has(entry.doi)) continue;
          const item = collectionIndex.byDoi.get(entry.doi);
          if (!item) continue;
          itemByDoi.set(entry.doi, item);
          resolvedDois += 1;
        }
        setZoteroProgress(resolvedDois, totalDois, `${resolvedDois} / ${totalDois}`);
      }

      // Fallback: scan top-level library items once for every DOI still missing.
      const missingDois = new Set();
      for (const data of runData) {
        for (const entry of data.dois) {
          if (!itemByDoi.has(entry.doi)) missingDois.add(entry.doi);
        }
      }
      if (missingDois.size) {
        $("#zoteroStatus").textContent = `Scanning ${library.name} for ${missingDois.size} remaining DOI(s)…`;
        const { byDoi } = await scanZoteroDoiIndex(
          apiKey,
          `${zoteroLibraryPath(library)}/items/top`,
          delayMs,
          ({ scanned, total: known }) => {
            setZoteroProgress(scanned, known || scanned || 1, `${scanned}${known ? ` / ${known}` : ""} items`);
            $("#zoteroDetail").textContent = `Scanned ${scanned} library item(s)${known ? ` of ${known}` : ""}.`;
          }
        );
        for (const doi of missingDois) {
          const item = byDoi.get(doi);
          if (!item) continue;
          itemByDoi.set(doi, item);
          resolvedDois += 1;
        }
        setZoteroProgress(resolvedDois, totalDois, `${resolvedDois} / ${totalDois}`);
      }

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
    $("#fetchMissingInsights").addEventListener("click", () => void fetchMissingInsights());
    $("#refreshInsights").addEventListener("click", () => void refreshInsightPanel());
    $("#saveZoteroKey").addEventListener("click", () => void saveZoteroApiKeyFromInput());
    $("#clearZoteroKey").addEventListener("click", () => void clearZoteroKey());
    $("#findZoteroGroups").addEventListener("click", () => void findWritableGroups());
    $("#zoteroLibrarySelect").addEventListener("change", updateZoteroLibraryDetail);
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
