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

  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  let stopRequested = false;
  let activeApiRequest = null;
  let taskRunning = false;
  let toastTimer = null;
  let columnTermWasEdited = false;
  let runsCache = [];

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
    $$(".run-rerun").forEach(button => { button.disabled = value; });
  }

  function clampInteger(value, minimum, maximum, fallback) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(maximum, Math.max(minimum, parsed));
  }

  function safeDelay(input) {
    const value = clampInteger(input.value, 2000, 60000, 2000);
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
      const status = response?.status ? ` (HTTP ${response.status})` : "";
      throw new Error(`${detail}${status}`);
    }
    return response.data;
  }

  async function requestStop() {
    stopRequested = true;
    $("#crawlStatus").textContent = "Stopping after the current request…";
    $("#columnStatus").textContent = "Stopping after the current request…";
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
    if (tabName === "database") void refreshDatabase();
  }

  function renderColumnChecklist() {
    const target = $("#columnChecklist");
    target.innerHTML = COLUMNS.map(column => `
      <label class="column-option">
        <input type="checkbox" value="${column.key}" checked>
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
      ? "One request per paper asks for all selected columns together; if SciSpace rejects the batched payload the collector falls back to one column per request."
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

  function runForSearchTerm(runs) {
    const term = SciSpaceDB.normalizeQueryText($("#columnSearchTerm").value);
    if (!term) return null;
    return runs.find(run => SciSpaceDB.normalizeQueryText(run.query) === term) || null;
  }

  function renderRunOptions(runs) {
    const select = $("#columnRunSelect");
    if (!select) return;
    if (!runs.length) {
      select.innerHTML = '<option value="">No search run yet — collect a query first</option>';
      select.disabled = true;
      return;
    }
    select.disabled = false;
    const previous = select.value;
    select.innerHTML = runs.map(run => `
      <option value="${escapeHtml(run.id)}">${escapeHtml(shortQuery(run.query))} · ${Number(run.paper_count || 0)} papers</option>
    `).join("");
    const fallback = runs.some(run => run.id === previous) ? previous : (runForSearchTerm(runs)?.id || runs[0].id);
    select.value = fallback;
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
    $("#pageStart").value = String(run.page_start || 1);
    $("#pageEnd").value = String(run.page_end || 10);
    $("#searchDelay").value = String(run.delay_ms || 2000);
    if (!columnTermWasEdited) $("#columnSearchTerm").value = run.query;
    setTab("collect");
    await runVectorCrawl(run);
  }

  // ---------------------------------------------------------------------------
  // Vector search crawl / re-run
  // ---------------------------------------------------------------------------

  async function runVectorCrawl(rerunOf = null) {
    if (taskRunning) return;

    const query = $("#searchQuery").value.trim();
    const pageStart = clampInteger($("#pageStart").value, 1, 10, 1);
    const pageEnd = clampInteger($("#pageEnd").value, 1, 10, 10);
    const language = $("#searchLanguage").value || "en";
    const delayMs = safeDelay($("#searchDelay"));
    const modelVariant = "V1";

    $("#pageStart").value = String(pageStart);
    $("#pageEnd").value = String(pageEnd);
    if (!query) return showToast("Enter a research query first.", true);
    if (pageEnd < pageStart) return showToast("Last page must be greater than or equal to first page.", true);

    try {
      await getActiveSciSpaceTab();
    } catch (error) {
      setBadge("SciSpace tab required", "error");
      return showToast(error.message, true);
    }

    stopRequested = false;
    setTaskRunning(true);
    const totalPages = pageEnd - pageStart + 1;
    let isRerunRun = Boolean(rerunOf);
    const expectedRunCount = (Number(rerunOf?.run_count) || 0) + 1;

    $("#crawlProgress").max = totalPages;
    $("#crawlProgress").value = 0;
    $("#crawlProgressText").textContent = `0 / ${totalPages}`;
    $("#crawlStatus").textContent = isRerunRun
      ? `Re-running this query (run ${expectedRunCount})…`
      : "Creating search run…";
    $("#crawlDetail").textContent = "The same query always reuses one run record.";

    let run;
    let previousUniqueIds = [];
    let terminalError = null;
    let pagesCompleted = 0;

    try {
      const started = await SciSpaceDB.startSearchRun({
        query,
        language,
        model_variant: modelVariant,
        page_start: pageStart,
        page_end: pageEnd,
        delay_ms: delayMs
      });
      run = started.run;
      previousUniqueIds = started.previousUniqueIds;
      isRerunRun = Boolean(started.existing);
      if (isRerunRun) {
        $("#crawlStatus").textContent = `Re-running this query (run ${run.run_count})…`;
      }

      // Pages outside the selected range belong to an older snapshot.
      await SciSpaceDB.clearRunPagesOutside(run.id, pageStart, pageEnd);

      for (let page = pageStart; page <= pageEnd; page += 1) {
        if (stopRequested) break;

        $("#crawlStatus").textContent = `Fetching page ${page}…`;
        $("#crawlDetail").textContent = `POST /api/vector-search · page ${page}`;

        try {
          const response = await callSciSpaceApi("/api/vector-search", {
            page,
            q: query,
            language,
            model_variant: modelVariant
          });
          const savedCount = await SciSpaceDB.saveSearchPage(run.id, page, response);
          pagesCompleted += 1;
          const uniqueIds = await SciSpaceDB.getUniqueIdsForRun(run.id);
          await SciSpaceDB.updateSearchRun(run.id, {
            pages_completed: pagesCompleted,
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

        if (page < pageEnd && !stopRequested) await sleep(delayMs);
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
      const deltaText = delta.added.length || delta.removed.length
        ? ` · ${delta.added.length ? `+${delta.added.length} new` : "no new papers"}${delta.removed.length ? `, −${delta.removed.length} dropped` : ""} versus the previous snapshot`
        : " · same paper list as the previous snapshot";

      const status = terminalError ? "failed" : (stopRequested ? "stopped" : "completed");
      await SciSpaceDB.updateSearchRun(run.id, {
        status,
        pages_completed: pagesCompleted,
        paper_count: uniqueIds.length,
        unique_ids: uniqueIds,
        last_delta: delta,
        completed_at: new Date().toISOString(),
        errors: run.errors
      });

      if (terminalError) {
        $("#crawlStatus").textContent = "Collection stopped because of an API error.";
        $("#crawlDetail").textContent = terminalError.message;
        showToast(`Crawl stopped: ${terminalError.message}`, true);
      } else if (stopRequested) {
        $("#crawlStatus").textContent = "Collection stopped by user.";
        $("#crawlDetail").textContent = `${pagesCompleted} pages re-read · ${uniqueIds.length} unique papers saved. Pages that were not reached keep their previous snapshot.`;
        showToast("Crawl stopped. Completed pages have been saved.");
      } else {
        $("#crawlStatus").textContent = isRerunRun ? "Search re-run completed." : "Collection completed.";
        $("#crawlDetail").textContent = `${pagesCompleted} pages completed · ${uniqueIds.length} unique papers saved${deltaText}.`;
        $("#crawlProgress").value = totalPages;
        $("#crawlProgressText").textContent = `${totalPages} / ${totalPages}`;
        showToast(`Done: ${uniqueIds.length} unique papers for this query.`);
      }
    } catch (error) {
      terminalError = error;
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
    const searchTerm = $("#columnSearchTerm").value.trim();
    const batchSize = clampInteger($("#batchSize").value, 1, 50, 20);
    const delayMs = safeDelay($("#columnDelay"));
    const strategy = $("#columnStrategy").value === "per-column" ? "per-column" : "per-paper";
    const skipStored = $("#skipStoredColumns").checked;
    $("#batchSize").value = String(batchSize);

    if (!searchTerm) return showToast("Enter a column search term first.", true);
    if (!columns.length) return showToast("Select at least one generic column.", true);

    let run;
    let uniqueIds;
    try {
      await getActiveSciSpaceTab();
      const selectedRunId = $("#columnRunSelect").value;
      run = selectedRunId ? await SciSpaceDB.getSearchRun(selectedRunId) : null;
      if (!run) run = await SciSpaceDB.getLatestRun();
      if (!run) throw new Error("There is no vector-search run yet. Collect search pages first.");
      uniqueIds = await SciSpaceDB.getUniqueIdsForRun(run.id);
      if (!uniqueIds.length) throw new Error("That search run has no paper IDs to query.");
    } catch (error) {
      return showToast(error.message, true);
    }

    return strategy === "per-column"
      ? runColumnFetchPerColumn({ run, uniqueIds, columns, searchTerm, batchSize, delayMs, skipStored })
      : runColumnFetchPerPaper({ run, uniqueIds, columns, searchTerm, delayMs, skipStored });
  }

  // Paper-major strategy: every paper is the "row" and all selected columns are
  // requested for that row. SciSpace can reuse one paper's context for all its
  // columns instead of loading many papers for one column.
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
    let batchRequests = 0;
    let singleRequests = 0;
    let savedCells = 0;
    let unresolved = 0;
    let consecutiveErrors = 0;
    let emptyBatchRuns = 0;
    // SciSpace wraps the single-column key as `key`. A multi-column payload is
    // not documented, so probe the two plausible spellings once and lock the
    // first that returns more than one parsed column for the same paper.
    const batchShapes = ["keys", "key"];
    let batchShapeIndex = 0;
    let batchSupported = null;

    const progress = () => {
      const resolved = savedCells + unresolved;
      const percent = Math.round((resolved / totalCells) * 100);
      $("#columnProgress").value = percent;
      $("#columnProgressText").textContent = `${percent}%`;
    };

    $("#columnProgress").value = 0;
    $("#columnProgressText").textContent = "0%";
    $("#columnStatus").textContent = `Preparing ${columns.length} columns for ${uniqueIds.length} papers…`;
    $("#columnDetail").textContent = `Run: ${shortQuery(run.query, 48)} · per-paper batching.`;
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

        let remaining = [...paper.keys];
        $("#columnStatus").textContent = `Paper ${paperIndex} of ${uniqueIds.length}`;
        $("#columnDetail").textContent = `${remaining.length} column${remaining.length === 1 ? "" : "s"} to fetch for ${paper.uid}.`;

        if (remaining.length >= 2 && batchSupported !== false) {
          for (let candidate = batchShapeIndex; candidate < batchShapes.length; candidate += 1) {
            const field = batchShapes[batchShapeIndex];
            batchRequests += 1;
            let response = null;
            try {
              response = await pacedRequest({ [field]: remaining, unique_ids: [paper.uid], ...columnRequestBase(searchTerm) });
              consecutiveErrors = 0;
            } catch (error) {
              if (stopRequested || /cancelled/i.test(error.message)) break outer;
              consecutiveErrors += 1;
              // A 4xx means this endpoint rejects the multi-column payload:
              // probe the other spelling once, then settle on single requests.
              if (!/HTTP 4\d\d/.test(error.message)) break;
              batchShapeIndex += 1;
              if (batchShapeIndex >= batchShapes.length) batchSupported = false;
              continue;
            }

            const cells = SciSpaceDB.extractColumnCells(response, paper.uid, remaining);
            if (cells.size >= 2) batchSupported = true;
            if (cells.size) {
              emptyBatchRuns = 0;
              await saveCells(paper.uid, cells);
              remaining = remaining.filter(key => !cells.has(key));
              break;
            }

            // A 2xx with nothing parseable is either an unsupported shape or
            // an empty paper. Try the other shape once; give up after a few.
            emptyBatchRuns += 1;
            if (emptyBatchRuns >= 3) {
              batchSupported = false;
              break;
            }
            if (batchShapeIndex < batchShapes.length - 1) {
              batchShapeIndex += 1;
              continue;
            }
            break;
          }
          progress();
        }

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

      const batchNote = batchSupported === false ? " · multi-column payload rejected; used single-column requests" : "";
      const skippedNote = skippedCells ? ` · ${skippedCells} already stored` : "";

      if (stopRequested) {
        $("#columnStatus").textContent = "Column retrieval stopped by user.";
        $("#columnDetail").textContent = `${savedCells} of ${totalCells} cells saved · ${batchRequests} batched + ${singleRequests} single requests${skippedNote}.`;
        showToast("Column retrieval stopped. Completed cells have been saved.");
      } else {
        $("#columnStatus").textContent = "Column retrieval completed.";
        $("#columnProgress").value = 100;
        $("#columnProgressText").textContent = "100%";
        $("#columnDetail").textContent = `${savedCells} of ${totalCells} cells saved · ${unresolved} unresolved · ${batchRequests} batched + ${singleRequests} single requests${skippedNote}${batchNote}.`;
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
    if (!confirm("Delete all papers, authors, search runs, vector pages, and column values from this browser profile?")) return;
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
    $("#columnSearchTerm").value = $("#searchQuery").value;
    $("#searchQuery").addEventListener("input", () => {
      if (!columnTermWasEdited) $("#columnSearchTerm").value = $("#searchQuery").value;
    });
    $("#columnSearchTerm").addEventListener("input", () => {
      columnTermWasEdited = true;
      if (!runsCache.length) return;
      const match = runForSearchTerm(runsCache);
      if (match) $("#columnRunSelect").value = match.id;
    });

    $$(".tab-button").forEach(button => button.addEventListener("click", () => setTab(button.dataset.tab)));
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
    $("#exportBackup").addEventListener("click", exportDatabase);
    $("#importFile").addEventListener("change", () => { $("#importBackup").disabled = !$("#importFile").files?.length; });
    $("#importBackup").addEventListener("click", importDatabase);
    $("#clearDatabase").addEventListener("click", clearDatabase);

    updateColumnStrategyHint();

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
