(() => {
  "use strict";

  const ALLOWED_PATHS = new Set([
    "/api/vector-search",
    "/api/paper-info/columns/bulk-data",
    "/api/paper-info/columns/data",
    "/api/paper-info/global-insights"
  ]);
  const activeControllers = new Map();

  function isSciSpacePage() {
    return location.protocol === "https:" &&
      (location.hostname === "scispace.com" || location.hostname.endsWith(".scispace.com"));
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "SCISPACE_CANCEL") {
      const controller = activeControllers.get(message.requestId);
      if (controller) controller.abort();
      sendResponse({ ok: true, cancelled: Boolean(controller) });
      return false;
    }

    if (message?.type !== "SCISPACE_FETCH") return false;

    if (!isSciSpacePage()) {
      sendResponse({ ok: false, error: "The active page is not SciSpace." });
      return false;
    }

    const requestId = String(message.requestId || "");
    const controller = new AbortController();
    activeControllers.set(requestId, controller);

    (async () => {
      const url = new URL(message.endpoint, location.origin);
      if (url.origin !== location.origin || !ALLOWED_PATHS.has(url.pathname)) {
        throw new Error("Request endpoint is not on the SciSpace API allowlist.");
      }

      const response = await fetch(url.href, {
        method: "POST",
        credentials: "include",
        headers: {
          "accept": "application/json, text/plain, */*",
          "content-type": "application/json"
        },
        body: JSON.stringify(message.payload || {}),
        signal: controller.signal
      });

      const responseText = await response.text();
      let responseData;
      try {
        responseData = responseText ? JSON.parse(responseText) : null;
      } catch {
        responseData = { raw_text: responseText };
      }

      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          data: responseData,
          error: `SciSpace returned HTTP ${response.status}.`
        };
      }

      return { ok: true, status: response.status, data: responseData };
    })()
      .then(sendResponse)
      .catch(error => {
        sendResponse({
          ok: false,
          error: error?.name === "AbortError" ? "Request cancelled." : (error?.message || String(error)),
          aborted: error?.name === "AbortError"
        });
      })
      .finally(() => activeControllers.delete(requestId));

    return true;
  });
})();
