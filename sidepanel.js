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

  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  let stopRequested = false;
  let activeApiRequest = null;
  let taskRunning = false;
  let toastTimer = null;
  let columnTermWasEdited = false;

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

  async function runVectorCrawl() {
    if (taskRunning) return;

    const query = $("#searchQuery").value.trim();
    const pageStart = clampInteger($("#pageStart").value, 1, 10, 1);
    const pageEnd = clampInteger($("#pageEnd").value, 1, 10, 10);
    const language = $("#searchLanguage").value || "en";
    const delayMs = safeDelay($("#searchDelay"));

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
    const run = {
      id: crypto.randomUUID(),
      query,
      language,
      model_variant: "V1",
      page_start: pageStart,
      page_end: pageEnd,
      delay_ms: delayMs,
      status: "running",
      pages_completed: 0,
      paper_count: 0,
      unique_ids: [],
      started_at: new Date().toISOString(),
      completed_at: null,
      errors: []
    };

    $("#crawlProgress").max = totalPages;
    $("#crawlProgress").value = 0;
    $("#crawlProgressText").textContent = `0 / ${totalPages}`;
    $("#crawlStatus").textContent = "Creating search run…";
    $("#crawlDetail").textContent = "Preparing local records.";

    let terminalError = null;
    let pagesCompleted = 0;

    try {
      await SciSpaceDB.putSearchRun(run);
      for (let page = pageStart; page <= pageEnd; page += 1) {
        if (stopRequested) break;

        $("#crawlStatus").textContent = `Fetching page ${page}…`;
        $("#crawlDetail").textContent = `POST /api/vector-search · page ${page}`;

        try {
          const response = await callSciSpaceApi("/api/vector-search", {
            page,
            q: query,
            language,
            model_variant: "V1"
          });
          const savedCount = await SciSpaceDB.saveSearchPage(run.id, page, response);
          pagesCompleted += 1;
          const uniqueIds = await SciSpaceDB.getUniqueIdsForRun(run.id);
          run.pages_completed = pagesCompleted;
          run.paper_count = uniqueIds.length;
          run.unique_ids = uniqueIds;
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
      const status = terminalError ? "failed" : (stopRequested ? "stopped" : "completed");
      await SciSpaceDB.updateSearchRun(run.id, {
        status,
        pages_completed: pagesCompleted,
        paper_count: uniqueIds.length,
        unique_ids: uniqueIds,
        completed_at: new Date().toISOString(),
        errors: run.errors
      });

      if (terminalError) {
        $("#crawlStatus").textContent = "Collection stopped because of an API error.";
        $("#crawlDetail").textContent = terminalError.message;
        showToast(`Crawl stopped: ${terminalError.message}`, true);
      } else if (stopRequested) {
        $("#crawlStatus").textContent = "Collection stopped by user.";
        $("#crawlDetail").textContent = `${pagesCompleted} pages completed · ${uniqueIds.length} unique papers saved.`;
        showToast("Crawl stopped. Completed pages have been saved.");
      } else {
        $("#crawlStatus").textContent = "Collection completed.";
        $("#crawlDetail").textContent = `${pagesCompleted} pages completed · ${uniqueIds.length} unique papers saved.`;
        $("#crawlProgress").value = totalPages;
        $("#crawlProgressText").textContent = `${totalPages} / ${totalPages}`;
        showToast(`Crawl complete: ${uniqueIds.length} unique papers saved.`);
      }
    } catch (error) {
      terminalError = error;
      try {
        await SciSpaceDB.updateSearchRun(run.id, {
          status: "failed",
          completed_at: new Date().toISOString(),
          errors: [{ message: error.message, at: new Date().toISOString() }]
        });
      } catch {
        // Preserve the original error for display.
      }
      $("#crawlStatus").textContent = "Collection failed.";
      $("#crawlDetail").textContent = error.message;
      showToast(error.message, true);
    } finally {
      setTaskRunning(false);
      await refreshDatabase();
    }
  }

  function extractColumnEntry(response, uniqueId) {
    const map = response?.data && typeof response.data === "object" && !Array.isArray(response.data)
      ? response.data
      : response;
    const entry = map?.[uniqueId];
    if (entry && Object.prototype.hasOwnProperty.call(entry, "data") && entry.data !== null && entry.data !== undefined) {
      return entry;
    }
    return null;
  }

  async function runColumnFetch() {
    if (taskRunning) return;

    const columns = selectedColumns();
    const searchTerm = $("#columnSearchTerm").value.trim();
    const batchSize = clampInteger($("#batchSize").value, 1, 50, 20);
    const delayMs = safeDelay($("#columnDelay"));
    $("#batchSize").value = String(batchSize);

    if (!searchTerm) return showToast("Enter a column search term first.", true);
    if (!columns.length) return showToast("Select at least one generic column.", true);

    let latestRun;
    let uniqueIds;
    try {
      await getActiveSciSpaceTab();
      latestRun = await SciSpaceDB.getLatestRun();
      if (!latestRun) throw new Error("There is no vector-search run yet. Collect search pages first.");
      uniqueIds = await SciSpaceDB.getUniqueIdsForRun(latestRun.id);
      if (!uniqueIds.length) throw new Error("The latest search run has no paper IDs to query.");
    } catch (error) {
      return showToast(error.message, true);
    }

    stopRequested = false;
    setTaskRunning(true);
    const chunksPerColumn = Math.ceil(uniqueIds.length / batchSize);
    const totalBulkSteps = columns.length * chunksPerColumn;
    let completedBulkSteps = 0;
    let storedValues = 0;
    let fallbackAttempts = 0;
    let unresolved = 0;
    let requestCount = 0;
    let taskError = null;

    $("#columnProgress").value = 0;
    $("#columnProgressText").textContent = "0%";
    $("#columnStatus").textContent = `Preparing ${columns.length} columns for ${uniqueIds.length} papers…`;
    $("#columnDetail").textContent = `Latest run: ${latestRun.query}`;

    async function pacedRequest(endpoint, payload) {
      if (requestCount > 0) await sleep(delayMs);
      if (stopRequested) throw new Error("Stopped by user.");
      requestCount += 1;
      return callSciSpaceApi(endpoint, payload);
    }

    try {
      outer: for (const column of columns) {
        const chunks = [];
        for (let offset = 0; offset < uniqueIds.length; offset += batchSize) {
          chunks.push(uniqueIds.slice(offset, offset + batchSize));
        }

        for (const chunk of chunks) {
          if (stopRequested) break outer;
          $("#columnStatus").textContent = `Fetching ${column.display_name}…`;
          $("#columnDetail").textContent = `Bulk request ${completedBulkSteps + 1} of ${totalBulkSteps}; ${chunk.length} paper IDs.`;

          const bulkResponse = await pacedRequest("/api/paper-info/columns/bulk-data", {
            key: column.key,
            search_term: searchTerm,
            language: $("#searchLanguage").value || "en",
            column_type: "GENERIC_COLUMN",
            entity_type: "PAPER",
            model_variant: "V1",
            unique_ids: chunk
          });

          const bulkMap = bulkResponse?.data && typeof bulkResponse.data === "object" && !Array.isArray(bulkResponse.data)
            ? bulkResponse.data
            : {};
          const notFoundIds = Array.isArray(bulkResponse?.not_found) ? bulkResponse.not_found : [];
          const missingIds = [];

          for (const uniqueId of chunk) {
            const entry = bulkMap[uniqueId];
            if (entry && Object.prototype.hasOwnProperty.call(entry, "data") && entry.data !== null && entry.data !== undefined) {
              await SciSpaceDB.saveColumnResult(column.key, searchTerm, uniqueId, entry);
              storedValues += 1;
            } else {
              missingIds.push(uniqueId);
            }
          }

          // The explicit not_found list is retained as a cue, but all absent IDs are also retried.
          const fallbackIds = [...new Set([...notFoundIds, ...missingIds])]
            .filter(uniqueId => chunk.includes(uniqueId) && !(
              bulkMap[uniqueId] && Object.prototype.hasOwnProperty.call(bulkMap[uniqueId], "data") &&
              bulkMap[uniqueId].data !== null && bulkMap[uniqueId].data !== undefined
            ));

          for (const uniqueId of fallbackIds) {
            if (stopRequested) break outer;
            fallbackAttempts += 1;
            $("#columnDetail").textContent = `${column.display_name}: retrying missing paper ${fallbackAttempts} one by one…`;
            const singleResponse = await pacedRequest("/api/paper-info/columns/data", {
              key: column.key,
              search_term: searchTerm,
              unique_ids: [uniqueId],
              language: $("#searchLanguage").value || "en",
              column_type: "GENERIC_COLUMN",
              entity_type: "PAPER",
              model_variant: "V1"
            });
            const singleEntry = extractColumnEntry(singleResponse, uniqueId);
            if (singleEntry) {
              await SciSpaceDB.saveColumnResult(column.key, searchTerm, uniqueId, singleEntry);
              storedValues += 1;
            } else {
              unresolved += 1;
            }
          }

          completedBulkSteps += 1;
          const percent = Math.round((completedBulkSteps / totalBulkSteps) * 100);
          $("#columnProgress").value = percent;
          $("#columnProgressText").textContent = `${percent}%`;
        }
      }

      if (taskError) throw taskError;
      if (stopRequested) {
        $("#columnStatus").textContent = "Column retrieval stopped by user.";
        $("#columnDetail").textContent = `${storedValues} values saved · ${fallbackAttempts} individual retries · ${unresolved} still missing.`;
        showToast("Column retrieval stopped. Completed values have been saved.");
      } else {
        $("#columnStatus").textContent = "Column retrieval completed.";
        $("#columnProgress").value = 100;
        $("#columnProgressText").textContent = "100%";
        $("#columnDetail").textContent = `${storedValues} values saved · ${fallbackAttempts} individual retries · ${unresolved} still missing.`;
        showToast(`Column retrieval complete: ${storedValues} values saved; ${unresolved} unresolved.`);
      }
    } catch (error) {
      $("#columnStatus").textContent = stopRequested ? "Column retrieval stopped." : "Column retrieval failed.";
      $("#columnDetail").textContent = `${error.message} · ${storedValues} values saved so far.`;
      if (!stopRequested) showToast(error.message, true);
    } finally {
      setTaskRunning(false);
      await refreshDatabase();
    }
  }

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
      const runs = await SciSpaceDB.getAllFromStore("searchRuns");
      runs.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
      const latestRuns = runs.slice(0, 5);
      $("#recentRuns").innerHTML = latestRuns.length ? latestRuns.map(run => `
        <article class="run-item">
          <div class="run-query" title="${escapeHtml(run.query)}">${escapeHtml(run.query)}</div>
          <div class="run-meta">
            <span>${escapeHtml(run.status || "unknown")} · ${Number(run.paper_count || 0)} papers</span>
            <span>${escapeHtml(formatDate(run.started_at))}</span>
          </div>
        </article>
      `).join("") : '<p class="muted small">No searches recorded yet.</p>';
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
    $("#columnSearchTerm").addEventListener("input", () => { columnTermWasEdited = true; });

    $$(".tab-button").forEach(button => button.addEventListener("click", () => setTab(button.dataset.tab)));
    $("#startCrawl").addEventListener("click", runVectorCrawl);
    $("#fetchColumns").addEventListener("click", runColumnFetch);
    $("#stopTask").addEventListener("click", requestStop);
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
