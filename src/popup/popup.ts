import type { HarChunk, HarState, RuntimeMessage, TabState } from "../shared/events";
import { originPattern, siteKey } from "../shared/site";
import { PAYPAL_WINDOW_ORIGINS } from "../shared/paypal-url";

/**
 * Toolbar popup: per-site enable toggle and a quick status. Enabling asks Chrome for access to
 * this one site, registers the instrumentation for it and reloads the tab.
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
// Network log (HAR): record, stop, save. Works without enabling the inspector on the site.
// --------------------------------------------------------------------------------------------

const harBtn = $<HTMLButtonElement>("har-btn");
const harNote = $("har-note");
const harRedact = $<HTMLInputElement>("har-redact");
const harAgain = $<HTMLButtonElement>("har-again");
let harStatus: HarState["status"] = "idle";
let harBusy = false;
/** A message that should stay up until the state changes (a failure, or "saved"). */
let harMessage = "";

const HAR_IDLE_NOTE =
  "Saves everything this page loads and sends into one file (a “HAR” file) that you can share with support. The page reloads when recording starts.";

function renderHar(state: HarState): void {
  if (state.status !== harStatus) harMessage = "";
  harStatus = state.status;
  const n = `${state.requests} request${state.requests === 1 ? "" : "s"}`;
  harBtn.classList.toggle("recording", state.status === "recording");
  harAgain.hidden = state.status !== "ready";
  if (state.status === "recording") {
    harBtn.textContent = "Stop & download";
    harNote.textContent =
      harMessage ||
      `Recording… ${n} so far. Use the page as usual, then come back here and stop. Chrome shows a “started debugging this browser” bar while recording — that is expected; closing it ends the recording.`;
  } else if (state.status === "ready") {
    harBtn.textContent = "Download network log";
    const why =
      state.ended === "cancelled"
        ? "Recording ended because Chrome’s debugging bar was closed. "
        : state.ended === "closed"
          ? "Recording ended because the page went away. "
          : "";
    harNote.textContent = harMessage || `${why}${n} recorded and ready to save.`;
  } else {
    harBtn.textContent = "Record & download network log";
    harNote.textContent = harMessage || HAR_IDLE_NOTE;
  }
}

async function saveHar(tabId: number): Promise<void> {
  const parts: string[] = [];
  let filename = "network-log.har";
  for (let index = 0; ; index++) {
    const piece = await send<HarChunk | null>({ type: "har-chunk", tabId, raw: !harRedact.checked, index });
    if (!piece) throw new Error("The recording is no longer available. Please record again.");
    parts.push(piece.chunk);
    filename = piece.filename;
    if (piece.done) break;
  }
  const url = URL.createObjectURL(new Blob(parts, { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  harMessage = `Saved to your Downloads folder as ${filename}.${
    harRedact.checked ? "" : " It contains passwords, cookies and tokens as they were sent — share it with care."
  }`;
}

async function startHar(tabId: number): Promise<void> {
  const permissions: chrome.permissions.Permissions = { permissions: ["debugger"] };
  let granted = await chrome.permissions.contains(permissions);
  if (!granted) {
    // If the popup closes while the prompt is open, the service worker starts the recording.
    await chrome.storage.session.set({ pendingHar: { tabId } });
    granted = await chrome.permissions.request(permissions);
    await chrome.storage.session.remove("pendingHar");
  }
  if (!granted) {
    harMessage = "Chrome was not given permission to record, so nothing was recorded.";
    return;
  }
  const result = await send<{ ok: boolean; error?: string }>({ type: "har-start", tabId });
  if (!result.ok) harMessage = `Recording could not start: ${result.error ?? "unknown error"}`;
}

function initHar(tabId: number): void {
  const refresh = async () => renderHar(await send<HarState>({ type: "har-state", tabId }));
  const run = async (action: () => Promise<void>) => {
    if (harBusy) return;
    harBusy = true;
    harBtn.disabled = true;
    try {
      await action();
    } catch (err) {
      harMessage = `Something went wrong: ${String((err as Error)?.message ?? err)}`;
    } finally {
      harBusy = false;
      harBtn.disabled = false;
      const keep = harMessage;
      await refresh().catch(() => undefined);
      if (keep && !harMessage) {
        harMessage = keep;
        await refresh().catch(() => undefined);
      }
    }
  };

  harBtn.addEventListener("click", () =>
    run(async () => {
      if (harStatus === "idle") {
        await startHar(tabId);
      } else {
        if (harStatus === "recording") {
          harNote.textContent = "Finishing the recording…";
          await send<HarState>({ type: "har-stop", tabId });
        }
        await saveHar(tabId);
      }
    }),
  );
  harAgain.addEventListener("click", () =>
    run(async () => {
      await send({ type: "har-discard", tabId });
      await startHar(tabId);
    }),
  );

  void refresh().then(() => (harBtn.disabled = false));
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
    harNote.textContent = "Open the web page you want a network log of, then click this icon again.";
    return;
  }
  const tabId = tab.id;
  initHar(tabId);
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
