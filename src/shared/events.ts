/**
 * Event schema shared by the MAIN-world instrumentation, the service worker and the panel.
 * Everything here must be structured-clone / JSON safe.
 */

import type { FrameworkInfo } from "./frameworks";

/** JSON-safe representation of an arbitrary page value. Special values use a `$t` marker object. */
export type Serialized =
  | null
  | boolean
  | number
  | string
  | Serialized[]
  | { [key: string]: Serialized };

export interface FnMarker {
  $t: "fn";
  name: string;
  src: string;
  truncated?: boolean;
}

export interface Frame {
  fn?: string;
  url: string;
  line: number;
  col: number;
}

export interface TargetInfo {
  /** How the merchant referred to the container: a selector string or an element. */
  kind: "selector" | "element" | "elements" | "none" | "other";
  /** The selector as given, or a generated description such as `div#paypal-buttons.checkout`. */
  selector: string;
  exists: boolean;
  /** Number of elements matching the selector (selectors only). */
  matchCount?: number;
  connected?: boolean;
  visible?: boolean;
  hiddenReason?: string;
  width?: number;
  height?: number;
  /** A stable per-page id for the element, so repeated renders into one container can be counted. */
  elementId?: number;
}

export interface ErrorInfo {
  name: string;
  message: string;
  stack?: string;
}

export interface BaseEvent {
  /** Monotonic per-frame sequence number. */
  seq: number;
  /** Epoch milliseconds. */
  t: number;
  /** performance.now() in the emitting frame. */
  pt: number;
  detector: string;
  frameUrl: string;
  isTop: boolean;
}

export type Generation = "v5" | "v6" | "unknown";

export interface SdkScriptEvent extends BaseEvent {
  type: "sdk-script";
  scriptId: number;
  src: string;
  attrs: Record<string, string>;
  /** `parser`: present in the HTML as it was parsed. `dynamic`: added by script. `existing`: already there when we started. */
  insertedBy: "parser" | "dynamic" | "existing";
  async: boolean;
  defer: boolean;
  inHead: boolean;
  /** The page code that gave the script its address (`script.src = …`), when that was seen. */
  stack?: Frame[];
  /** The page had changed its address without reloading (a single-page-app route change) before the script was added. */
  softNavigation?: boolean;
  /** The visitor had clicked, tapped or typed on the page before the script was added. */
  afterInteraction?: boolean;
}

/**
 * A moment in the top-level page's own load, from the browser's performance records. The event's
 * time (`t` / `pt`) is when the milestone happened, not when it was reported.
 */
export interface PageTimingEvent extends BaseEvent {
  type: "page-timing";
  milestone: PageMilestone;
}

export type PageMilestone = "response-start" | "first-contentful-paint" | "dom-content-loaded" | "largest-contentful-paint" | "load";

export interface SdkScriptLoadedEvent extends BaseEvent {
  type: "sdk-script-loaded";
  scriptId: number;
  ok: boolean;
  durationMs?: number;
  /**
   * From the browser's Resource Timing entry for the script, as performance.now() values in the
   * emitting frame: when the download started and when the last byte arrived.
   */
  fetchStartPt?: number;
  responseEndPt?: number;
}

export interface SdkGlobalEvent extends BaseEvent {
  type: "sdk-global";
  namespace: string;
  generation: Generation;
  version?: string;
  keys: string[];
}

export interface ComponentCreateEvent extends BaseEvent {
  type: "component-create";
  componentId: number;
  parentId?: number;
  api: string;
  generation: Generation;
  namespace: string;
  config: Serialized;
  stack: Frame[];
  error?: ErrorInfo;
}

export interface ComponentMethodEvent extends BaseEvent {
  type: "component-method";
  callId: number;
  componentId: number;
  method: string;
  args: Serialized[];
  target?: TargetInfo;
  stack: Frame[];
}

export interface ComponentMethodResultEvent extends BaseEvent {
  type: "component-method-result";
  callId: number;
  componentId: number;
  method: string;
  outcome: "returned" | "resolved" | "threw" | "rejected";
  value?: Serialized;
  error?: ErrorInfo;
  durationMs: number;
}

export interface CallbackStartEvent extends BaseEvent {
  type: "callback-start";
  invocationId: number;
  componentId: number;
  name: string;
  args: Serialized[];
}

export interface CallbackEndEvent extends BaseEvent {
  type: "callback-end";
  invocationId: number;
  componentId: number;
  name: string;
  outcome: "returned" | "resolved" | "threw" | "rejected";
  wasAsync: boolean;
  value?: Serialized;
  error?: ErrorInfo;
  durationMs: number;
}

/** A call the merchant made on the `actions` object inside a callback, e.g. `actions.order.create(...)`. */
export interface ActionCallEvent extends BaseEvent {
  type: "action-call";
  invocationId: number;
  componentId: number;
  callback: string;
  path: string;
  args: Serialized[];
}

export interface NetworkEvent extends BaseEvent {
  type: "network";
  requestId: number;
  phase: "start" | "end";
  api: "fetch" | "xhr";
  method: string;
  url: string;
  /** Which callback / call this request is attributed to. */
  invocationId?: number;
  componentId?: number;
  callback?: string;
  /**
   * `sync`: started in the synchronous part of the callback (certain).
   * `pending`: started while the callback's promise was still pending (likely).
   * `adopted`: started just before an SDK call such as `session.start()` (likely).
   */
  attribution: "sync" | "pending" | "adopted";
  status?: number;
  ok?: boolean;
  durationMs?: number;
  error?: string;
  requestBody?: string;
  responseBody?: string;
  stack?: Frame[];
}

export interface ApiCallEvent extends BaseEvent {
  type: "api-call";
  namespace: string;
  name: string;
  args: Serialized[];
  result?: Serialized;
  error?: ErrorInfo;
  stack: Frame[];
}

export interface DomElementEvent extends BaseEvent {
  type: "dom-element";
  kind: "message-attr" | "web-component";
  tag: string;
  attrs: Record<string, string>;
  target: TargetInfo;
}

export interface EnvEvidenceEvent extends BaseEvent {
  type: "env-evidence";
  env: "sandbox" | "production";
  source: string;
}

/**
 * What a document embeds: the sites of its visible iframes (scheme and host only) and how many
 * PayPal button frames it contains. Lets the panel say when checkout lives in a frame that is not
 * being inspected.
 */
export interface FrameEvidenceEvent extends BaseEvent {
  type: "frame-evidence";
  sites: { site: string; count: number }[];
  paypalButtons: number;
}

/** Another library on the page that can load the SDK on the merchant's behalf. */
export interface LoaderEvidenceEvent extends BaseEvent {
  type: "loader-evidence";
  library: "braintree-web";
  version?: string;
  /** Braintree's PayPal Checkout component (the part with `loadPayPalSDK()`) is present. */
  paypalCheckout: boolean;
  /** Where it was seen, e.g. `script tags` or `window.braintree`. */
  source: string;
}

/** A front-end framework the page is built with (React, Next.js, Vue…). */
export interface FrameworkEvidenceEvent extends BaseEvent {
  type: "framework-evidence";
  framework: FrameworkInfo;
}

/**
 * The SDK's checkout window (popup or in-page overlay). Seen from the merchant page as the overlay
 * element the SDK adds to the page while PayPal's window is open.
 */
export interface CheckoutWindowEvent extends BaseEvent {
  type: "checkout-window";
  windowId: number;
  phase: "open" | "info" | "close";
  /** `popup` or `iframe`, read from the SDK's overlay; absent until known. */
  context?: string;
}

/**
 * A page of PayPal's own checkout window, recorded by the service worker from the window's URL
 * (host and path only — never the query string). Only with the optional paypal.com permission.
 */
export interface PayPalPageEvent extends BaseEvent {
  type: "paypal-page";
  windowTabId: number;
  phase: "opened" | "navigated" | "closed";
  host?: string;
  path?: string;
  /** Decoded `code` of PayPal's generic error page. */
  errorCode?: string;
  title?: string;
}

/**
 * A window or tab the inspected page opened, recorded by the service worker the moment Chrome
 * creates it. Only the tab's id and the time: no URL, so no permission is involved. It gives the
 * checkout popup its real opening time; the SDK's overlay can appear on the page seconds later.
 */
export interface WindowOpenedEvent extends BaseEvent {
  type: "window-opened";
  windowTabId: number;
}

export interface NoteEvent extends BaseEvent {
  type: "note";
  level: "info" | "warning";
  message: string;
}

export type PpiEvent =
  | SdkScriptEvent
  | SdkScriptLoadedEvent
  | SdkGlobalEvent
  | ComponentCreateEvent
  | ComponentMethodEvent
  | ComponentMethodResultEvent
  | CallbackStartEvent
  | CallbackEndEvent
  | ActionCallEvent
  | NetworkEvent
  | ApiCallEvent
  | DomElementEvent
  | EnvEvidenceEvent
  | LoaderEvidenceEvent
  | FrameworkEvidenceEvent
  | FrameEvidenceEvent
  | CheckoutWindowEvent
  | PayPalPageEvent
  | WindowOpenedEvent
  | PageTimingEvent
  | NoteEvent;

export type PpiEventType = PpiEvent["type"];

/** Distributive omit so event payloads keep their discriminated shape. */
export type EventPayload = PpiEvent extends infer E
  ? E extends PpiEvent
    ? Omit<E, keyof BaseEvent> & { detector?: string }
    : never
  : never;

/** An event as stored by the service worker: tagged with the frame it came from. */
export type StoredEvent = PpiEvent & { frameId: number };

export interface Settings {
  captureBodies: boolean;
}

export const DEFAULT_SETTINGS: Settings = { captureBodies: false };

/** postMessage envelopes between the MAIN-world script and the ISOLATED relay. */
export const MSG_MAIN = "__ppi_main__";
export const MSG_RELAY = "__ppi_relay__";

export interface MainMessage {
  source: typeof MSG_MAIN;
  kind: "hello" | "events";
  events?: PpiEvent[];
}

export interface RelayMessage {
  source: typeof MSG_RELAY;
  kind: "ready";
  settings: Settings;
}

/** chrome.runtime messages. */
export type RuntimeMessage =
  | { type: "page-start"; url: string }
  | { type: "events"; events: PpiEvent[] }
  | { type: "get-state"; tabId: number }
  | { type: "enable"; origin: string; tabId: number }
  | { type: "disable"; origin: string; tabId: number }
  | { type: "collect-scripts" }
  /** Panel → service worker: DevTools pages cannot message tabs themselves. */
  | { type: "collect-scripts-for"; tabId: number }
  /** Popup → service worker: the one-click network log (HAR) recording. */
  | { type: "har-state"; tabId: number }
  | { type: "har-start"; tabId: number }
  /** Popup → service worker: switch the inspector on for the site (no reload) and start recording. */
  | { type: "bundle-start"; tabId: number; origin: string }
  /** Popup → service worker: what the inspector captured on each page of the recording. */
  | { type: "bundle-pages"; tabId: number }
  | { type: "har-stop"; tabId: number }
  | { type: "har-chunk"; tabId: number; raw: boolean; index: number }
  | { type: "har-discard"; tabId: number };

/** What a recording is for: the debug bundle (inspector capture and network log) or the network log alone. */
export type RecordingKind = "bundle" | "har";

export interface HarState {
  status: "idle" | "recording" | "ready";
  kind?: RecordingKind;
  requests: number;
  startedAt?: number;
  /** How a finished recording ended: by the button, by dismissing Chrome's debugging bar, or with the tab. */
  ended?: "stopped" | "cancelled" | "closed";
}

/** A piece of a finished HAR file (it can be too large for one message). */
export interface HarChunk {
  chunk: string;
  done: boolean;
  filename: string;
  /** Requests in the file that were linked to the PayPal callback that made them. */
  linked: number;
}

/** What the inspector captured on one page. */
export interface CapturedPage {
  url: string;
  events: StoredEvent[];
}

export interface TabState {
  /** The optional paypal.com permission is granted, so PayPal's checkout window can be followed. */
  followsPayPal: boolean;
  origin: string | null;
  enabled: boolean;
  hasPermission: boolean;
  detected: boolean;
  eventCount: number;
  issues: { error: number; warning: number; info: number };
}

export type PanelPortMessage =
  | { type: "snapshot"; url: string; events: StoredEvent[] }
  | { type: "events"; events: StoredEvent[] }
  | { type: "reset"; url: string };

export interface CollectedScripts {
  pageUrl: string;
  external: string[];
  inline: { index: number; text: string }[];
}
