import type { CapturedPage, HarChunk, HarState, RecordingKind, RuntimeMessage, TabState } from "../shared/events";
import { originPattern, siteKey } from "../shared/site";
import { PAYPAL_WINDOW_ORIGINS } from "../shared/paypal-url";

/**
 * Toolbar popup: records a debug bundle (or a network log alone), and has the per-site enable
 * toggle and a quick status. Enabling asks Chrome for access to this one site, registers the
 * instrumentation for it and reloads the tab.
 */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const checkbox = $<HTMLInputElement>("enabled");
const siteEl = $("site");
const noteEl = $("note");
const statusEl = $("status");
const detectedEl = $("detected");
const countsEl = $("counts");
const follow = $<HTMLInputElement>("follow");

function send<T>(message: RuntimeMessage): Promise<T> {
  return chrome.runtime.sendMessage(message) as Promise<T>;
}

async function currentTab(): Promise<chrome.tabs.Tab | undefined> {
  // `?tabId=` lets the popup be opened as a normal page (used by the end-to-end tests).
  const override = new URLSearchParams(location.search).get("tabId");
  if (override) return chrome.tabs.get(Number(override));
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function renderState(state: TabState): void {
  if (!follow.disabled) follow.checked = state.followsPayPal;
  checkbox.checked = state.enabled && state.hasPermission;
  statusEl.hidden = !checkbox.checked;
  if (!checkbox.checked) {
    noteEl.textContent = state.enabled
      ? "Access to this site was removed. Turn the switch on again to re-enable."
      : "Off. The page is not touched until you enable it. Enabling reloads the tab.";
    return;
  }
  noteEl.textContent = "On. The PayPal SDK on this site is being observed.";
  detectedEl.className = "status-line" + (state.detected ? " ok" : "");
  detectedEl.textContent = state.detected ? "PayPal SDK detected" : "No PayPal SDK detected on this page yet";
  countsEl.replaceChildren();
  if (state.detected) {
    const total = state.issues.error + state.issues.warning + state.issues.info;
    if (total === 0) {
      const chip = document.createElement("span");
      chip.className = "count";
      chip.textContent = "No issues found";
      countsEl.append(chip);
    }
    for (const severity of ["error", "warning", "info"] as const) {
      const n = state.issues[severity];
      if (!n) continue;
      const chip = document.createElement("span");
      chip.className = `count ${severity}`;
      chip.textContent = `${n} ${severity}${n === 1 || severity === "info" ? "" : "s"}`;
      countsEl.append(chip);
    }
  }
}

// --------------------------------------------------------------------------------------------
// Recording: the debug bundle (inspector capture and network log in one .zip), or the network log
// (HAR) alone, which works without enabling the inspector on the site.
// --------------------------------------------------------------------------------------------

const recordBtn = $<HTMLButtonElement>("record-btn");
const harNote = $("har-note");
const harRedact = $<HTMLInputElement>("har-redact");
const harOnly = $<HTMLButtonElement>("har-only");
const harAgain = $<HTMLButtonElement>("har-again");
let harStatus: HarState["status"] = "idle";
let harKind: RecordingKind = "bundle";
let harBusy = false;
/** A message that should stay up until the state changes (a failure, or "saved"). */
let harMessage = "";

const IDLE_NOTE =
  "Records what the PayPal SDK does on this page and everything the page loads and sends, and saves both as one .zip file to send to the SDK team. Chrome asks for access to this site the first time. The page reloads when recording starts.";

function renderHar(state: HarState): void {
  if (state.status !== harStatus) harMessage = "";
  harStatus = state.status;
  harKind = state.kind ?? "bundle";
  const bundle = harKind === "bundle";
  const n = `${state.requests} request${state.requests === 1 ? "" : "s"}`;
  recordBtn.classList.toggle("recording", state.status === "recording");
  harAgain.hidden = state.status !== "ready";
  harOnly.hidden = state.status === "recording" || (state.status === "ready" && !bundle);
  if (state.status === "recording") {
    recordBtn.textContent = "Stop & download";
    harNote.textContent =
      harMessage ||
      `Recording… ${n} so far. Use the page as usual, then come back here and stop. Chrome shows a “started debugging this browser” bar while recording — that is expected; closing it ends the recording.`;
  } else if (state.status === "ready") {
    recordBtn.textContent = bundle ? "Download debug bundle" : "Download network log";
    harOnly.textContent = "Download the network log only (.har)";
    const why =
      state.ended === "cancelled"
        ? "Recording ended because Chrome’s debugging bar was closed. "
        : state.ended === "closed"
          ? "Recording ended because the page went away. "
          : "";
    harNote.textContent = harMessage || `${why}${n} recorded and ready to save.`;
  } else {
    recordBtn.textContent = "Record debug bundle";
    harOnly.textContent = "Record the network log only (.har)";
    harNote.textContent = harMessage || IDLE_NOTE;
  }
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const RAW_WARNING = " It contains passwords, cookies and tokens as they were sent — share it with care.";

/** The finished network log, fetched from the service worker in pieces. */
async function fetchHar(tabId: number, raw: boolean): Promise<{ parts: string[]; filename: string; linked: number }> {
  const parts: string[] = [];
  for (let index = 0; ; index++) {
    const piece = await send<HarChunk | null>({ type: "har-chunk", tabId, raw, index });
    if (!piece) throw new Error("The recording is no longer available. Please record again.");
    parts.push(piece.chunk);
    if (piece.done) return { parts, filename: piece.filename, linked: piece.linked };
  }
}

async function saveHar(tabId: number): Promise<void> {
  const raw = !harRedact.checked;
  const { parts, filename } = await fetchHar(tabId, raw);
  saveBlob(new Blob(parts, { type: "application/json" }), filename);
  harMessage = `Saved to your Downloads folder as ${filename}.${raw ? RAW_WARNING : ""}`;
}

async function saveBundle(tabId: number): Promise<void> {
  const raw = !harRedact.checked;
  harNote.textContent = "Building the bundle… keep this window open.";
  const state = await send<HarState>({ type: "har-state", tabId });
  const har = await fetchHar(tabId, raw);
  const pages = await send<CapturedPage[]>({ type: "bundle-pages", tabId });
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  // Loaded on demand: it carries the code analysis, which the popup otherwise has no use for.
  const { buildRecordedBundle } = (await import(chrome.runtime.getURL("bundle.js"))) as typeof import("../bundle/collect");
  const bundle = await buildRecordedBundle({
    tabId,
    tabUrl: tab?.url,
    pages,
    network: { source: "recording", text: har.parts, requests: state.requests, linked: har.linked },
    raw,
    recording: state.startedAt === undefined ? undefined : { startedAt: state.startedAt, ended: state.ended },
  });
  saveBlob(bundle.blob, bundle.filename);
  const missing =
    bundle.pages === 0
      ? " The inspector was not running on this site, so it holds the network log only."
      : bundle.detected
        ? ""
        : " No PayPal SDK was seen on the page.";
  harMessage = `Saved to your Downloads folder as ${bundle.filename}.${missing}${raw ? RAW_WARNING : ""}`;
}

async function startHar(tabId: number): Promise<void> {
  const result = await send<{ ok: boolean; error?: string }>({ type: "har-start", tabId });
  if (!result.ok) harMessage = `Recording could not start: ${result.error ?? "unknown error"}`;
}

/** Asks for access to the site (the inspector needs it), then starts the inspector and the recording together. */
async function startBundle(tabId: number, site: string): Promise<void> {
  const origins = [originPattern(site)];
  let granted = await chrome.permissions.contains({ origins });
  if (!granted) {
    // If the popup closes while the prompt is open, the service worker starts the recording.
    await chrome.storage.session.set({ pendingEnable: { site, tabId, record: true } });
    granted = await chrome.permissions.request({ origins });
    await chrome.storage.session.remove("pendingEnable");
  }
  if (!granted) {
    await startHar(tabId);
    harMessage ||= "Access to this site was not granted, so only the network log is being recorded.";
    return;
  }
  const result = await send<{ ok: boolean; error?: string }>({ type: "bundle-start", tabId, origin: site });
  if (!result.ok) harMessage = `Recording could not start: ${result.error ?? "unknown error"}`;
}

function initHar(tabId: number, site: string): void {
  const refresh = async () => renderHar(await send<HarState>({ type: "har-state", tabId }));
  const run = async (action: () => Promise<void>) => {
    if (harBusy) return;
    harBusy = true;
    recordBtn.disabled = harOnly.disabled = harAgain.disabled = true;
    try {
      await action();
    } catch (err) {
      harMessage = `Something went wrong: ${String((err as Error)?.message ?? err)}`;
    } finally {
      harBusy = false;
      recordBtn.disabled = harOnly.disabled = harAgain.disabled = false;
      const keep = harMessage;
      await refresh().catch(() => undefined);
      if (keep && !harMessage) {
        harMessage = keep;
        await refresh().catch(() => undefined);
      }
    }
  };

  recordBtn.addEventListener("click", () =>
    run(async () => {
      if (harStatus === "idle") {
        await startBundle(tabId, site);
        return;
      }
      let kind = harKind;
      if (harStatus === "recording") {
        harNote.textContent = "Finishing the recording…";
        kind = (await send<HarState>({ type: "har-stop", tabId })).kind ?? kind;
      }
      if (kind === "bundle") await saveBundle(tabId);
      else await saveHar(tabId);
    }),
  );
  harOnly.addEventListener("click", () => run(() => (harStatus === "idle" ? startHar(tabId) : saveHar(tabId))));
  harAgain.addEventListener("click", () =>
    run(async () => {
      const kind = harKind;
      await send({ type: "har-discard", tabId });
      if (kind === "bundle") await startBundle(tabId, site);
      else await startHar(tabId);
    }),
  );

  void refresh().then(() => (recordBtn.disabled = harOnly.disabled = false));
  setInterval(() => {
    if (!harBusy) void refresh().catch(() => undefined);
  }, 1000);
}

// Independent of the per-site switch: it only decides whether Chrome tells the extension the URL
// of PayPal's checkout window.
follow.addEventListener("change", async () => {
  follow.disabled = true;
  try {
    if (follow.checked) follow.checked = await chrome.permissions.request({ origins: PAYPAL_WINDOW_ORIGINS });
    else await chrome.permissions.remove({ origins: PAYPAL_WINDOW_ORIGINS });
  } catch {
    follow.checked = await chrome.permissions.contains({ origins: PAYPAL_WINDOW_ORIGINS }).catch(() => false);
  } finally {
    follow.disabled = false;
  }
});

async function init(): Promise<void> {
  follow.checked = await chrome.permissions.contains({ origins: PAYPAL_WINDOW_ORIGINS }).catch(() => false);
  const tab = await currentTab();
  const site = tab?.url ? siteKey(tab.url) : null;
  if (!tab?.id || !site) {
    siteEl.textContent = "";
    checkbox.disabled = true;
    noteEl.textContent = "This page cannot be inspected (only http and https pages can).";
    harNote.textContent = "Open the web page you want to record, then click this icon again.";
    return;
  }
  const tabId = tab.id;
  initHar(tabId, site);
  siteEl.textContent = site;
  // The switch stays disabled until the real state is shown: a click before that would act on
  // the wrong state (and could switch an enabled site off).
  checkbox.disabled = true;
  renderState(await send<TabState>({ type: "get-state", tabId }));
  checkbox.disabled = false;

  checkbox.addEventListener("change", async () => {
    checkbox.disabled = true;
    try {
      if (checkbox.checked) {
        const origins = [originPattern(site)];
        let granted = await chrome.permissions.contains({ origins });
        if (!granted) {
          // If the popup closes while the prompt is open, the service worker finishes the job.
          await chrome.storage.session.set({ pendingEnable: { site, tabId } });
          granted = await chrome.permissions.request({ origins });
          await chrome.storage.session.remove("pendingEnable");
        }
        if (!granted) {
          checkbox.checked = false;
          noteEl.textContent = "Permission was not granted, so nothing was enabled.";
          return;
        }
        noteEl.textContent = "Enabling and reloading the tab…";
        await send({ type: "enable", origin: site, tabId });
      } else {
        noteEl.textContent = "Disabling and reloading the tab…";
        await send({ type: "disable", origin: site, tabId });
      }
      renderState(await send<TabState>({ type: "get-state", tabId }));
    } catch (err) {
      noteEl.textContent = `Something went wrong: ${String((err as Error)?.message ?? err)}`;
    } finally {
      checkbox.disabled = false;
    }
  });

  // Keep the status fresh while the popup is open (the page reloads after enabling).
  setInterval(async () => {
    if (checkbox.disabled) return;
    try {
      renderState(await send<TabState>({ type: "get-state", tabId }));
    } catch {
      /* ignore */
    }
  }, 1500);
}

void init();
