import {
  DEFAULT_SETTINGS,
  MSG_MAIN,
  MSG_RELAY,
  type CollectedScripts,
  type MainMessage,
  type RelayMessage,
  type RuntimeMessage,
  type Settings,
} from "../shared/events";

/**
 * ISOLATED-world content script. Forwards events from the page's MAIN world to the service worker
 * and tells the MAIN-world script what the user's settings are. It never changes the page.
 */

const isTop = window.top === window;
let settings: Settings = { ...DEFAULT_SETTINGS };
let settingsLoaded = false;
let helloSeen = false;

function send(message: RuntimeMessage): void {
  try {
    chrome.runtime.sendMessage(message).catch(() => undefined);
  } catch {
    /* extension was reloaded or disabled */
  }
}

function announceReady(): void {
  if (!settingsLoaded) return;
  const message: RelayMessage = { source: MSG_RELAY, kind: "ready", settings };
  const origin = location.origin && location.origin !== "null" ? location.origin : "*";
  window.postMessage(message, origin);
}

if (isTop) send({ type: "page-start", url: location.href });

window.addEventListener("message", (e: MessageEvent) => {
  if (e.source !== window) return;
  const data = e.data as MainMessage | undefined;
  if (!data || data.source !== MSG_MAIN) return;
  if (data.kind === "hello") {
    helloSeen = true;
    announceReady();
  } else if (data.kind === "events" && Array.isArray(data.events)) {
    send({ type: "events", events: data.events });
  }
});

// A change notification can arrive before the initial read returns; the read may then be stale
// (issued before the change was committed), so it must not overwrite the newer value.
let changedSinceStart = false;

chrome.storage.local.get("settings").then(
  (stored) => {
    if (!changedSinceStart) settings = { ...DEFAULT_SETTINGS, ...((stored.settings as Partial<Settings>) || {}) };
    settingsLoaded = true;
    announceReady();
  },
  () => {
    settingsLoaded = true;
    announceReady();
  },
);
void helloSeen;

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings) return;
  changedSinceStart = true;
  settings = { ...DEFAULT_SETTINGS, ...((changes.settings.newValue as Partial<Settings>) || {}) };
  announceReady();
});

/** The panel asks for the page's scripts when it runs static analysis. */
chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  if (message?.type !== "collect-scripts" || !isTop) return undefined;
  const external: string[] = [];
  const inline: CollectedScripts["inline"] = [];
  let index = 0;
  for (const script of Array.from(document.scripts)) {
    const type = (script.type || "").toLowerCase();
    if (type && !/javascript|ecmascript|module/.test(type)) continue;
    if (script.src) {
      if (/^https?:/.test(script.src) && !external.includes(script.src)) external.push(script.src);
    } else {
      const text = script.textContent || "";
      if (text.length > 0 && text.length < 2_000_000) inline.push({ index, text });
      index++;
    }
  }
  const result: CollectedScripts = { pageUrl: location.href, external, inline };
  sendResponse(result);
  return undefined;
});
