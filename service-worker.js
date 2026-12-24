const PANEL_PATH = "sidepanel.html";

function isSciSpaceUrl(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      (url.hostname === "scispace.com" || url.hostname.endsWith(".scispace.com"));
  } catch {
    return false;
  }
}

async function configureTab(tabId, url) {
  try {
    await chrome.sidePanel.setOptions({
      tabId,
      path: PANEL_PATH,
      enabled: isSciSpaceUrl(url)
    });
  } catch (error) {
    // Tabs can disappear while Chrome is dispatching tab events.
    console.debug("SciSpace panel tab configuration skipped:", error?.message || error);
  }
}

async function initializePanelAvailability() {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  // Disable the default/global panel first; only explicitly allow SciSpace tabs.
  await chrome.sidePanel.setOptions({ path: PANEL_PATH, enabled: false });
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map(tab => configureTab(tab.id, tab.url)));
}

chrome.runtime.onInstalled.addListener(() => {
  void initializePanelAvailability();
});

chrome.runtime.onStartup.addListener(() => {
  void initializePanelAvailability();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || tab.url;
  if (url) void configureTab(tabId, url);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    await configureTab(tabId, tab.url);
  } catch (error) {
    console.debug("Could not inspect activated tab:", error?.message || error);
  }
});
