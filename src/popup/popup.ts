import type { RuntimeMessage, TabState } from "../shared/events";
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
    return;
  }
  const tabId = tab.id;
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
