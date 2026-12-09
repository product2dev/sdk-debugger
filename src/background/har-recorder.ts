import type { HarChunk, HarState, RecordingKind, StoredEvent } from "../shared/events";
import { HarLog, harFilename, type Har } from "../har/build";
import { redactHar } from "../har/redact";
import { linkHarToCallbacks } from "../har/link";

/**
 * Records a tab's network traffic through chrome.debugger and turns it into a HAR file, so a user
 * can get one without opening DevTools. Needs the "debugger" permission, which Chrome does not allow
 * to be optional, so it is granted at install. While a recording runs Chrome shows its "started
 * debugging this browser" bar; dismissing that bar ends the recording (what was captured is kept).
 *
 * Recordings live in memory only: they hold cookies and bodies, so they are never written to
 * storage, and they are lost if the browser stops this worker.
 */

interface Recording {
  /** The tab the user started recording on. */
  tabId: number;
  kind: RecordingKind;
  /** That tab plus the windows it opened (PayPal's checkout window). */
  attached: Set<number>;
  log: HarLog;
  url: string;
  startedAt: number;
  work: Set<Promise<unknown>>;
}

interface Finished {
  har: Har;
  filename: string;
  requests: number;
  kind: RecordingKind;
  startedAt: number;
  ended: NonNullable<HarState["ended"]>;
  /** The serialized file, kept while the popup fetches it in pieces. */
  text?: { raw: boolean; value: string; linked: number };
}

const CHUNK_CHARS = 4_000_000;
const FLUSH_TIMEOUT_MS = 3000;

const recordings = new Map<number, Recording>();
const byAttachedTab = new Map<number, Recording>();
const finished = new Map<number, Finished>();
const starting = new Map<number, Promise<void>>();
let listening = false;
let onChange: (tabId: number) => void = () => undefined;

/** Called whenever a recording starts or ends, so the toolbar badge can follow. */
export function onRecordingChange(listener: (tabId: number) => void): void {
  onChange = listener;
}

export function isRecording(tabId: number): boolean {
  return recordings.has(tabId);
}

export function harState(tabId: number): HarState {
  const recording = recordings.get(tabId);
  if (recording) return { status: "recording", kind: recording.kind, requests: recording.log.requestCount, startedAt: recording.startedAt };
  const done = finished.get(tabId);
  if (done) return { status: "ready", kind: done.kind, requests: done.requests, startedAt: done.startedAt, ended: done.ended };
  return { status: "idle", requests: 0 };
}

type Target = chrome.debugger.DebuggerSession;

function send<T = unknown>(target: Target, method: string, params?: object): Promise<T> {
  return chrome.debugger.sendCommand(target, method, params) as Promise<T>;
}

function track(recording: Recording, work: Promise<unknown>): void {
  const settled = work.catch(() => undefined).finally(() => recording.work.delete(settled));
  recording.work.add(settled);
}

/** Switches on network events for a target, and for the frames and workers under it. */
async function enableTarget(recording: Recording, target: Target): Promise<void> {
  try {
    await send(target, "Network.enable", { maxPostDataSize: 65536 });
    if (!target.sessionId) {
      await send(target, "Page.enable").catch(() => undefined);
      const tree = await send<{ frameTree?: { frame?: { id?: string } } }>(target, "Page.getFrameTree").catch(() => undefined);
      const frameId = tree?.frameTree?.frame?.id;
      if (frameId) recording.log.markMainFrame(String(target.tabId), frameId);
    }
    // Frames on other sites (PayPal's buttons and card fields) are separate targets. They are held
    // at their start until this function has run for them: a frame that is already loading when
    // its network events are switched on has no document body to give.
    await send(target, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => undefined);
  } finally {
    if (target.sessionId) await send(target, "Runtime.runIfWaitingForDebugger").catch(() => undefined);
  }
}

async function attachTab(recording: Recording, tabId: number): Promise<void> {
  await chrome.debugger.attach({ tabId }, "1.3");
  recording.attached.add(tabId);
  byAttachedTab.set(tabId, recording);
  await enableTarget(recording, { tabId });
}

function decodeBody(body: string, base64Encoded: boolean): string {
  if (!base64Encoded) return body;
  const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function handleEvent(source: Target, method: string, params?: any): void {
  if (source.tabId === undefined) return;
  const recording = byAttachedTab.get(source.tabId);
  if (!recording) return;
  const tab = String(source.tabId);
  const session = source.sessionId ?? "";

  if (method === "Target.attachedToTarget") {
    track(recording, enableTarget(recording, { tabId: source.tabId, sessionId: params.sessionId }));
    return;
  }
  recording.log.handle(tab, session, method, params);

  if (method === "Network.requestWillBeSent" && params.request?.hasPostData && params.request.postData === undefined) {
    track(
      recording,
      send<{ postData: string }>(source, "Network.getRequestPostData", { requestId: params.requestId }).then((r) =>
        recording.log.setPostData(tab, params.requestId, r.postData),
      ),
    );
  } else if (method === "Network.loadingFinished" && recording.log.wantsBody(tab, params.requestId)) {
    // Fetched right away: Chrome discards bodies when the page navigates.
    track(
      recording,
      send<{ body: string; base64Encoded: boolean }>(source, "Network.getResponseBody", { requestId: params.requestId }).then((r) =>
        recording.log.setBody(tab, params.requestId, decodeBody(r.body, r.base64Encoded)),
      ),
    );
  }
}

function finish(recording: Recording, ended: Finished["ended"]): void {
  if (recordings.get(recording.tabId) !== recording) return;
  recordings.delete(recording.tabId);
  for (const tabId of recording.attached) byAttachedTab.delete(tabId);
  const har = recording.log.build({ name: chrome.runtime.getManifest().name, version: chrome.runtime.getManifest().version });
  finished.set(recording.tabId, {
    har,
    filename: harFilename(recording.url, new Date(recording.startedAt)),
    requests: har.log.entries.length,
    kind: recording.kind,
    startedAt: recording.startedAt,
    ended,
  });
  onChange(recording.tabId);
}

function handleDetach(source: chrome.debugger.Debuggee, reason: string): void {
  if (source.tabId === undefined) return;
  const recording = byAttachedTab.get(source.tabId);
  if (!recording) return;
  byAttachedTab.delete(source.tabId);
  recording.attached.delete(source.tabId);
  // A window the page opened was closed: the recording of the page itself goes on.
  if (source.tabId !== recording.tabId) return;
  for (const tabId of recording.attached) chrome.debugger.detach({ tabId }).catch(() => undefined);
  finish(recording, reason === "canceled_by_user" ? "cancelled" : "closed");
}

function handleTabCreated(tab: chrome.tabs.Tab): void {
  if (tab.id === undefined || tab.openerTabId === undefined) return;
  const recording = byAttachedTab.get(tab.openerTabId);
  if (!recording) return;
  const tabId = tab.id;
  recording.log.startPage(String(tabId), tab.pendingUrl || tab.url || "New window", Date.now());
  track(recording, attachTab(recording, tabId));
}

/** Adds the debugger listeners once. */
function listen(): boolean {
  if (!chrome.debugger) return false;
  if (listening) return true;
  listening = true;
  chrome.debugger.onEvent.addListener(handleEvent);
  chrome.debugger.onDetach.addListener(handleDetach);
  chrome.tabs.onCreated.addListener(handleTabCreated);
  return true;
}

async function begin(tabId: number, kind: RecordingKind): Promise<void> {
  if (!listen()) throw new Error("Chrome has not granted permission to record yet.");
  const tab = await chrome.tabs.get(tabId);
  const recording: Recording = {
    tabId,
    kind,
    attached: new Set(),
    log: new HarLog(),
    url: tab.url ?? "",
    startedAt: Date.now(),
    work: new Set(),
  };
  recording.log.startPage(String(tabId), tab.url ?? "", recording.startedAt);
  try {
    await attachTab(recording, tabId);
  } catch (err) {
    byAttachedTab.delete(tabId);
    chrome.debugger.detach({ tabId }).catch(() => undefined);
    throw err;
  }
  finished.delete(tabId);
  recordings.set(tabId, recording);
  onChange(tabId);
  // Reloaded so the file holds the page load from its first request.
  await chrome.tabs.reload(tabId).catch(() => undefined);
}

export function startRecording(tabId: number, kind: RecordingKind = "har"): Promise<void> {
  if (recordings.has(tabId)) return Promise.resolve();
  let pending = starting.get(tabId);
  if (!pending) {
    pending = begin(tabId, kind).finally(() => starting.delete(tabId));
    starting.set(tabId, pending);
  }
  return pending;
}

export async function stopRecording(tabId: number): Promise<HarState> {
  const recording = recordings.get(tabId);
  if (recording) {
    // Give bodies that are still being fetched a moment to arrive.
    await Promise.race([Promise.allSettled([...recording.work]), new Promise((resolve) => setTimeout(resolve, FLUSH_TIMEOUT_MS))]);
    const attached = [...recording.attached];
    finish(recording, "stopped");
    await Promise.all(attached.map((id) => chrome.debugger.detach({ tabId: id }).catch(() => undefined)));
  }
  return harState(tabId);
}

/**
 * One piece of the finished file. The popup asks for them in order and saves the result. `pages` is
 * what the inspector captured during the recording: requests made inside PayPal callbacks are
 * marked with the callback (before redaction, so the URLs still match).
 */
export function harChunk(tabId: number, raw: boolean, index: number, pages: StoredEvent[][] = []): HarChunk | null {
  const done = finished.get(tabId);
  if (!done) return null;
  if (!done.text || done.text.raw !== raw || index === 0) {
    const linked = linkHarToCallbacks(done.har, pages);
    done.text = { raw, linked, value: JSON.stringify(raw ? done.har : redactHar(done.har), null, 1) };
  }
  const { value, linked } = done.text;
  const start = index * CHUNK_CHARS;
  const last = start + CHUNK_CHARS >= value.length;
  const chunk = value.slice(start, start + CHUNK_CHARS);
  if (last) done.text = undefined;
  return { chunk, done: last, filename: done.filename, linked };
}

export function discardRecording(tabId: number): void {
  finished.delete(tabId);
}

// A worker that was restarted has lost its recordings: drop the debugger sessions it left behind so
// Chrome's debugging bar does not stay up. (Detaching a tab this extension is not attached to fails
// harmlessly.)
if (chrome.debugger) {
  listen();
  chrome.debugger
    .getTargets()
    .then((targets) => {
      for (const t of targets) {
        if (t.attached && t.tabId !== undefined && !byAttachedTab.has(t.tabId)) chrome.debugger.detach({ tabId: t.tabId }).catch(() => undefined);
      }
    })
    .catch(() => undefined);
}
