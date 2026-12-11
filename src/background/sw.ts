import type { CapturedPage, PanelPortMessage, PpiEvent, RuntimeMessage, StoredEvent, TabState } from "../shared/events";
import { buildModel } from "../analysis/model";
import { countIssues, runLint } from "../analysis/lint";
import { originPattern, siteKey } from "../shared/site";
import { PAYPAL_WINDOW_ORIGINS, describePayPalUrl } from "../shared/paypal-url";
import { discardRecording, harChunk, harState, isRecording, onRecordingChange, startRecording, stopRecording } from "./har-recorder";

/**
 * Service worker: registers the content scripts for the sites the user enabled, buffers captured
 * events per tab (so the panel can be opened later), and keeps the toolbar badge up to date.
 * It makes no network requests. Recording a network log (HAR) lives in har-recorder.ts.
 */

const MAIN_SCRIPT_ID = "ppi-main";
const RELAY_SCRIPT_ID = "ppi-relay";
const MAX_EVENTS_PER_TAB = 8000;
const MAX_PERSIST_BYTES = 6_000_000;

interface TabBuffer {
  url: string;
  events: StoredEvent[];
}

const tabs = new Map<number, TabBuffer>();
const ports = new Map<number, Set<chrome.runtime.Port>>();
const badgeTimers = new Map<number, ReturnType<typeof setTimeout>>();
const persistTimers = new Map<number, ReturnType<typeof setTimeout>>();
const lastIssues = new Map<number, TabState["issues"]>();
/**
 * What the inspector captured on each page of a tab's recording. A buffer only holds the current
 * page, and a checkout often ends on another one (a "thank you" page), so pages are kept here as
 * the tab leaves them, and the last one when the recording ends. Memory only, like the recording.
 */
const recordedPages = new Map<number, CapturedPage[]>();
const MAX_RECORDED_PAGES = 30;

// --------------------------------------------------------------------------------------------
// Buffer persistence (the worker can be stopped at any time)
// --------------------------------------------------------------------------------------------

const restored: Promise<void> = chrome.storage.session
  .get(null)
  .then((all) => {
    for (const [key, value] of Object.entries(all)) {
      const m = /^tab:(\d+)$/.exec(key);
      if (m && value && !tabs.has(Number(m[1]))) tabs.set(Number(m[1]), value as TabBuffer);
    }
  })
  .catch(() => undefined);

function schedulePersist(tabId: number): void {
  if (persistTimers.has(tabId)) return;
  persistTimers.set(
    tabId,
    setTimeout(() => {
      persistTimers.delete(tabId);
      const buffer = tabs.get(tabId);
      if (!buffer) return;
      try {
        if (JSON.stringify(buffer).length > MAX_PERSIST_BYTES) return;
        chrome.storage.session.set({ [`tab:${tabId}`]: buffer }).catch(() => undefined);
      } catch {
        /* too large or not serializable: keep it in memory only */
      }
    }, 800),
  );
}

// --------------------------------------------------------------------------------------------
// Site enablement
// --------------------------------------------------------------------------------------------

async function getEnabledSites(): Promise<string[]> {
  const stored = await chrome.storage.local.get("enabledSites");
  return Array.isArray(stored.enabledSites) ? (stored.enabledSites as string[]) : [];
}

async function hasPermission(site: string): Promise<boolean> {
  try {
    return await chrome.permissions.contains({ origins: [originPattern(site)] });
  } catch {
    return false;
  }
}

let syncing: Promise<void> = Promise.resolve();

/** Makes the registered content scripts match the list of enabled sites that still have permission. */
function syncRegistrations(): Promise<void> {
  syncing = syncing.then(doSync, doSync);
  return syncing;
}

async function doSync(): Promise<void> {
  const sites = await getEnabledSites();
  const allowed: string[] = [];
  for (const site of sites) if (await hasPermission(site)) allowed.push(originPattern(site));

  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [MAIN_SCRIPT_ID, RELAY_SCRIPT_ID] }).catch(() => []);
  if (existing.length) {
    await chrome.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) }).catch(() => undefined);
  }
  if (allowed.length === 0) return;
  await chrome.scripting.registerContentScripts([
    {
      id: MAIN_SCRIPT_ID,
      js: ["inject.js"],
      matches: allowed,
      runAt: "document_start",
      world: "MAIN",
      allFrames: true,
      persistAcrossSessions: true,
    },
    {
      id: RELAY_SCRIPT_ID,
      js: ["relay.js"],
      matches: allowed,
      runAt: "document_start",
      world: "ISOLATED",
      allFrames: true,
      persistAcrossSessions: true,
    },
  ]);
}

async function enableSite(site: string, tabId?: number): Promise<void> {
  const sites = await getEnabledSites();
  if (!sites.includes(site)) await chrome.storage.local.set({ enabledSites: [...sites, site] });
  await syncRegistrations();
  if (tabId !== undefined) await chrome.tabs.reload(tabId).catch(() => undefined);
}

async function disableSite(site: string, tabId?: number): Promise<void> {
  const sites = await getEnabledSites();
  await chrome.storage.local.set({ enabledSites: sites.filter((s) => s !== site) });
  await syncRegistrations();
  await chrome.permissions.remove({ origins: [originPattern(site)] }).catch(() => undefined);
  if (tabId !== undefined) {
    tabs.delete(tabId);
    lastIssues.delete(tabId);
    chrome.storage.session.remove(`tab:${tabId}`).catch(() => undefined);
    setBadge(tabId, "", "#5f6368");
    await chrome.tabs.reload(tabId).catch(() => undefined);
  }
}

chrome.runtime.onInstalled.addListener(() => void syncRegistrations());
chrome.runtime.onStartup.addListener(() => void syncRegistrations());

// The popup can close while Chrome's permission prompt is showing, so the enable is finished here.
chrome.permissions.onAdded.addListener(async () => {
  const { pendingEnable } = await chrome.storage.session.get("pendingEnable");
  const pending = pendingEnable as { site: string; tabId: number; record?: boolean } | undefined;
  if (pending && (await hasPermission(pending.site))) {
    await chrome.storage.session.remove("pendingEnable");
    if (pending.record) await startBundle(pending.site, pending.tabId).catch(() => undefined);
    else await enableSite(pending.site, pending.tabId);
  } else {
    await syncRegistrations();
  }
});
chrome.permissions.onRemoved.addListener(() => void syncRegistrations());

// --------------------------------------------------------------------------------------------
// Badge
// --------------------------------------------------------------------------------------------

function setBadge(tabId: number, text: string, color: string): void {
  chrome.action.setBadgeText({ tabId, text }).catch(() => undefined);
  chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => undefined);
  chrome.action.setBadgeTextColor?.({ tabId, color: "#ffffff" }).catch(() => undefined);
}

function scheduleBadge(tabId: number): void {
  if (badgeTimers.has(tabId)) return;
  badgeTimers.set(
    tabId,
    setTimeout(() => {
      badgeTimers.delete(tabId);
      updateBadge(tabId);
    }, 400),
  );
}

function updateBadge(tabId: number): void {
  if (isRecording(tabId)) {
    setBadge(tabId, "REC", "#d93025");
    return;
  }
  const buffer = tabs.get(tabId);
  if (!buffer) {
    setBadge(tabId, "", "#5f6368");
    return;
  }
  try {
    const model = buildModel(buffer.events, buffer.url);
    if (!model.detected) {
      lastIssues.delete(tabId);
      setBadge(tabId, "", "#5f6368");
      return;
    }
    const counts = countIssues(runLint(model));
    lastIssues.set(tabId, counts);
    const problems = counts.error + counts.warning;
    if (counts.error) setBadge(tabId, String(problems), "#d93025");
    else if (counts.warning) setBadge(tabId, String(problems), "#b06000");
    else setBadge(tabId, "✓", "#188038");
  } catch {
    /* ignore */
  }
}

/** Keeps a page's capture if it belongs to the tab's recording (and not to an earlier page load). */
function keepRecordedPage(tabId: number, buffer: TabBuffer | undefined): void {
  const pages = recordedPages.get(tabId);
  const since = harState(tabId).startedAt;
  if (!pages || !buffer || since === undefined || pages.length >= MAX_RECORDED_PAGES) return;
  const last = buffer.events[buffer.events.length - 1];
  if (last && last.t >= since) pages.push({ url: buffer.url, events: buffer.events.slice() });
}

/**
 * The debug bundle's recording: the inspector is switched on for the site first (when Chrome has
 * granted access to it), so the one reload that starts the recording starts both.
 */
async function startBundle(site: string, tabId: number): Promise<void> {
  if (await hasPermission(site)) await enableSite(site);
  await startRecording(tabId, "bundle");
}

onRecordingChange((tabId) => {
  if (isRecording(tabId)) recordedPages.set(tabId, []);
  else keepRecordedPage(tabId, tabs.get(tabId));
  updateBadge(tabId);
});
// Chrome clears a tab's badge when the tab navigates.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status && isRecording(tabId)) updateBadge(tabId);
});

// --------------------------------------------------------------------------------------------
// Messages
// --------------------------------------------------------------------------------------------

function broadcast(tabId: number, message: PanelPortMessage): void {
  const set = ports.get(tabId);
  if (!set) return;
  for (const port of set) {
    try {
      port.postMessage(message);
    } catch {
      set.delete(port);
    }
  }
}

function handlePageStart(tabId: number, url: string): void {
  if (isRecording(tabId)) keepRecordedPage(tabId, tabs.get(tabId));
  tabs.set(tabId, { url, events: [] });
  lastIssues.delete(tabId);
  updateBadge(tabId);
  broadcast(tabId, { type: "reset", url });
  schedulePersist(tabId);
}

function handleEvents(tabId: number, frameId: number, url: string | undefined, events: PpiEvent[]): void {
  let buffer = tabs.get(tabId);
  if (!buffer) {
    buffer = { url: url ?? "", events: [] };
    tabs.set(tabId, buffer);
  }
  const room = MAX_EVENTS_PER_TAB - buffer.events.length;
  if (room <= 0) return;
  const stored = events.slice(0, room).map((e) => ({ ...e, frameId }) as StoredEvent);
  buffer.events.push(...stored);
  broadcast(tabId, { type: "events", events: stored });
  scheduleBadge(tabId);
  schedulePersist(tabId);
}

async function getState(tabId: number): Promise<TabState> {
  await restored;
  let site: string | null = null;
  try {
    const tab = await chrome.tabs.get(tabId);
    site = tab.url ? siteKey(tab.url) : null;
  } catch {
    site = null;
  }
  const sites = await getEnabledSites();
  const buffer = tabs.get(tabId);
  let detected = false;
  if (buffer) {
    try {
      detected = buildModel(buffer.events, buffer.url).detected;
    } catch {
      detected = false;
    }
  }
  return {
    followsPayPal: await chrome.permissions.contains({ origins: PAYPAL_WINDOW_ORIGINS }).catch(() => false),
    origin: site,
    enabled: !!site && sites.includes(site),
    hasPermission: !!site && (await hasPermission(site)),
    detected,
    eventCount: buffer?.events.length ?? 0,
    issues: lastIssues.get(tabId) ?? { error: 0, warning: 0, info: 0 },
  };
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  switch (message?.type) {
    case "page-start":
      if (sender.tab?.id !== undefined && sender.frameId === 0) {
        const tabId = sender.tab.id;
        void restored.then(() => handlePageStart(tabId, message.url));
      }
      return undefined;
    case "events":
      if (sender.tab?.id !== undefined && Array.isArray(message.events)) {
        const tabId = sender.tab.id;
        const frameId = sender.frameId ?? 0;
        const url = sender.tab.url;
        void restored.then(() => handleEvents(tabId, frameId, url, message.events));
      }
      return undefined;
    case "get-state":
      getState(message.tabId).then(sendResponse);
      return true;
    case "collect-scripts-for":
      chrome.tabs
        .sendMessage(message.tabId, { type: "collect-scripts" } satisfies RuntimeMessage, { frameId: 0 })
        .then(sendResponse, () => sendResponse(null));
      return true;
    case "enable":
      enableSite(message.origin, message.tabId).then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case "disable":
      disableSite(message.origin, message.tabId).then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case "har-state":
      sendResponse(harState(message.tabId));
      return undefined;
    case "har-start":
      startRecording(message.tabId).then(
        () => sendResponse({ ok: true }),
        (e) => sendResponse({ ok: false, error: String((e as Error)?.message ?? e) }),
      );
      return true;
    case "har-stop":
      stopRecording(message.tabId).then(sendResponse);
      return true;
    case "bundle-start":
      startBundle(message.origin, message.tabId).then(
        () => sendResponse({ ok: true }),
        (e) => sendResponse({ ok: false, error: String((e as Error)?.message ?? e) }),
      );
      return true;
    case "bundle-pages":
      sendResponse(recordedPages.get(message.tabId) ?? []);
      return undefined;
    case "har-chunk":
      sendResponse(harChunk(message.tabId, message.raw, message.index, (recordedPages.get(message.tabId) ?? []).map((p) => p.events)));
      return undefined;
    case "har-discard":
      recordedPages.delete(message.tabId);
      discardRecording(message.tabId);
      sendResponse(harState(message.tabId));
      return undefined;
  }
  return undefined;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "ppi-panel") return;
  let tabId: number | undefined;
  port.onMessage.addListener((message: { type: string; tabId?: number }) => {
    if (message.type === "init" && typeof message.tabId === "number") {
      tabId = message.tabId;
      let set = ports.get(tabId);
      if (!set) {
        set = new Set();
        ports.set(tabId, set);
      }
      set.add(port);
      const id = tabId;
      void restored.then(() => {
        const buffer = tabs.get(id);
        const snapshot: PanelPortMessage = { type: "snapshot", url: buffer?.url ?? "", events: buffer?.events ?? [] };
        try {
          port.postMessage(snapshot);
        } catch {
          /* panel closed */
        }
      });
    } else if (message.type === "clear" && tabId !== undefined) {
      const buffer = tabs.get(tabId);
      if (buffer) buffer.events = [];
      schedulePersist(tabId);
      scheduleBadge(tabId);
    }
  });
  port.onDisconnect.addListener(() => {
    if (tabId !== undefined) ports.get(tabId)?.delete(port);
  });
});

// --------------------------------------------------------------------------------------------
// PayPal's checkout window
// --------------------------------------------------------------------------------------------
//
// With the optional paypal.com permission, Chrome reports the URL of PayPal's checkout window as
// the buyer moves through it. Only the host and path are kept. Without the permission Chrome does
// not give this worker the URL at all, so only the time a window was opened is recorded. Nothing
// is injected into PayPal's pages.

interface PayPalWindow {
  owner: number;
  seen: boolean;
  last?: string;
}
const paypalWindows = new Map<number, PayPalWindow>();
let syntheticSeq = 0;

const windowsRestored: Promise<void> = chrome.storage.session
  .get("paypalWindows")
  .then((stored) => {
    for (const [id, value] of Object.entries((stored.paypalWindows as Record<string, PayPalWindow>) ?? {})) {
      if (!paypalWindows.has(Number(id))) paypalWindows.set(Number(id), value);
    }
  })
  .catch(() => undefined);

function persistWindows(): void {
  chrome.storage.session.set({ paypalWindows: Object.fromEntries(paypalWindows) }).catch(() => undefined);
}

function recordPayPalPage(owner: number, windowTabId: number, phase: "opened" | "navigated" | "closed", location?: { host: string; path: string; errorCode?: string }): void {
  const event = {
    type: "paypal-page",
    seq: ++syntheticSeq,
    t: Date.now(),
    pt: -1,
    detector: "paypal",
    frameUrl: "",
    isTop: false,
    windowTabId,
    phase,
    ...location,
  } as PpiEvent;
  handleEvents(owner, -1, undefined, [event]);
}

chrome.tabs.onCreated.addListener((tab) => {
  const opener = tab.openerTabId;
  if (tab.id === undefined || opener === undefined) return;
  const id = tab.id;
  const t = Date.now();
  void Promise.all([restored, windowsRestored]).then(() => {
    // Only windows opened from a tab that is being inspected.
    if (!tabs.has(opener)) return;
    paypalWindows.set(id, { owner: opener, seen: false });
    persistWindows();
    // The time the window was created is the checkout popup's real opening time. No URL is read.
    const event = { type: "window-opened", seq: ++syntheticSeq, t, pt: -1, detector: "paypal", frameUrl: "", isTop: false, windowTabId: id } as PpiEvent;
    handleEvents(opener, -1, undefined, [event]);
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return; // absent unless the paypal.com permission was granted
  const url = changeInfo.url;
  void Promise.all([restored, windowsRestored]).then(() => {
    const w = paypalWindows.get(tabId);
    if (!w) return;
    const location = describePayPalUrl(url);
    if (!location) return;
    const key = `${location.host}${location.path}|${location.errorCode ?? ""}`;
    if (!w.seen) {
      w.seen = true;
      recordPayPalPage(w.owner, tabId, "opened");
    }
    if (w.last === key) return;
    w.last = key;
    recordPayPalPage(w.owner, tabId, "navigated", location);
    persistWindows();
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void windowsRestored.then(() => {
    const w = paypalWindows.get(tabId);
    if (!w) return;
    paypalWindows.delete(tabId);
    persistWindows();
    if (w.seen) recordPayPalPage(w.owner, tabId, "closed");
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  ports.delete(tabId);
  lastIssues.delete(tabId);
  recordedPages.delete(tabId);
  discardRecording(tabId);
  chrome.storage.session.remove(`tab:${tabId}`).catch(() => undefined);
});
