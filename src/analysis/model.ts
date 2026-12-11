import type {
  ErrorInfo,
  Frame,
  Generation,
  PageMilestone,
  PpiEvent,
  Serialized,
  StoredEvent,
  TargetInfo,
} from "../shared/events";
import type { FrameworkInfo } from "../shared/frameworks";
import { isMarker, isPlainSerialized } from "../shared/serialize";
import { globalRef, siteKey } from "../shared/site";
import { parseSdkUrl, type ParsedSdkUrl } from "../detectors/paypal/sdk-url";

/**
 * Folds the raw event log into a structured description of the integration. Pure: the same code
 * runs in the service worker (for the badge), in the panel, and in unit tests.
 */

export interface SdkLoad {
  id: string;
  detector: string;
  frameId: number;
  frameUrl: string;
  isTop: boolean;
  src: string;
  attrs: Record<string, string>;
  insertedBy: "parser" | "dynamic" | "existing";
  async: boolean;
  defer: boolean;
  inHead: boolean;
  t: number;
  loaded?: boolean;
  loadMs?: number;
  /** Epoch ms: when the script finished loading and executing (its `load` event). */
  loadedT?: number;
  /** Epoch ms, from Resource Timing: download start and end. */
  fetchStartT?: number;
  responseEndT?: number;
  /** The page code that set the script's address, innermost frame first (script-inserted loads only). */
  stack?: Frame[];
  /** The page had changed route without reloading before the script was added. */
  softNavigation?: boolean;
  /** The visitor had clicked, tapped or typed before the script was added. */
  afterInteraction?: boolean;
  parsed: ParsedSdkUrl;
}

/** Moments of the top-level page's own load (epoch ms), where the browser reported them. */
export interface PageTimings {
  responseStartT?: number;
  firstContentfulPaintT?: number;
  domContentLoadedT?: number;
  largestContentfulPaintT?: number;
  loadT?: number;
}

export interface ButtonPhase {
  id: "before-request" | "sdk-load" | "page-setup" | "render";
  label: string;
  ms: number;
  note?: string;
}

/** How long the first PayPal button took to appear on this page load, as consecutive phases. */
export interface TimeToButton {
  componentUid: string;
  componentLabel: string;
  loadId: string;
  /** The phases add up to this. */
  totalMs: number;
  phases: ButtonPhase[];
}

export interface CallbackDef {
  name: string;
  source: string;
  fnName: string;
  truncated: boolean;
  /** The function is a forwarding wrapper (e.g. react-paypal-js proxies props), not merchant logic. */
  looksLikeProxy: boolean;
}

/** Rough registrable domain: `payments.shop.com` → `shop.com`, `pay.shop.co.uk` → `shop.co.uk`. */
function baseDomain(site: string): string {
  const labels = site.replace(/^https?:\/\//, "").split(".");
  if (labels.length <= 2) return labels.join(".");
  const n = labels[labels.length - 1].length === 2 && labels[labels.length - 2].length <= 3 ? 3 : 2;
  return labels.slice(-n).join(".");
}

export interface EmbeddedFrameSite {
  site: string;
  count: number;
  /** Events were received from a document on this site, so it is being inspected. */
  inspected: boolean;
  /** Shares the page's registrable domain (`payments.shop.com` on `www.shop.com`). */
  related: boolean;
}

export interface NetworkCall {
  requestId: number;
  api: "fetch" | "xhr";
  method: string;
  url: string;
  attribution: "sync" | "pending" | "adopted";
  callback?: string;
  t: number;
  status?: number;
  ok?: boolean;
  durationMs?: number;
  error?: string;
  requestBody?: string;
  responseBody?: string;
  stack?: Frame[];
  finished: boolean;
}

export interface ActionCall {
  path: string;
  args: Serialized[];
  t: number;
}

export interface Invocation {
  id: number;
  name: string;
  args: Serialized[];
  t: number;
  outcome?: "returned" | "resolved" | "threw" | "rejected";
  wasAsync?: boolean;
  value?: Serialized;
  error?: ErrorInfo;
  durationMs?: number;
  actionCalls: ActionCall[];
  network: NetworkCall[];
}

export interface MethodCall {
  callId: number;
  method: string;
  args: Serialized[];
  target?: TargetInfo;
  stack: Frame[];
  t: number;
  outcome?: "returned" | "resolved" | "threw" | "rejected";
  value?: Serialized;
  error?: ErrorInfo;
  durationMs?: number;
}

export interface ComponentModel {
  /** Unique across frames: `<frameId>:<componentId>`. */
  uid: string;
  /** Short label for the UI, e.g. `Buttons #1`. */
  label: string;
  detector: string;
  frameId: number;
  frameUrl: string;
  parentUid?: string;
  api: string;
  generation: Generation;
  namespace: string;
  config: Serialized;
  callbacks: CallbackDef[];
  stack: Frame[];
  callSite?: Frame;
  t: number;
  createError?: ErrorInfo;
  methods: MethodCall[];
  invocations: Invocation[];
  /** Requests attributed to the component but not to one callback invocation. */
  network: NetworkCall[];
}

export interface TimelineItem {
  t: number;
  /** Milliseconds since the page started loading (or since the first captured event when that is unknown). */
  offsetMs: number;
  kind:
    | "page"
    | "checkout"
    | "paypal-page"
    | "sdk-download"
    | "sdk-script"
    | "sdk-loaded"
    | "sdk-global"
    | "create"
    | "method"
    | "callback"
    | "action"
    | "network"
    | "api"
    | "dom"
    | "note";
  title: string;
  detail?: string;
  level?: "error" | "warning";
  durationMs?: number;
  componentUid?: string;
  frameId: number;
}

export interface CheckoutWindow {
  id: string;
  frameId: number;
  /** When the window opened: the popup's creation when Chrome reported it, otherwise `overlayT`. */
  openT: number;
  /** When the SDK's overlay appeared on the merchant page, which can be seconds after the popup opened. */
  overlayT: number;
  closeT?: number;
  /** `popup` or `iframe` (the SDK's in-page fallback when popups are blocked). */
  context?: string;
}

/** A page of PayPal's own checkout window (host and path only). */
export interface PayPalPage {
  windowTabId: number;
  t: number;
  phase: "opened" | "navigated" | "closed";
  host?: string;
  path?: string;
  errorCode?: string;
  title?: string;
}

export type AttemptOutcome = "approved" | "approved-then-error" | "error" | "cancelled" | "create-failed" | "stopped-by-page" | "abandoned" | "in-progress";

/** One run through checkout: from the buyer's click to approval, cancellation, error or drop-off. */
export interface CheckoutAttempt {
  id: number;
  componentUid: string;
  componentLabel: string;
  frameId: number;
  startT: number;
  endT?: number;
  click?: Invocation;
  create?: Invocation;
  /** The ID returned by createOrder / createSubscription…, for looking the attempt up elsewhere. */
  orderId?: string;
  window?: CheckoutWindow;
  /** Pages of PayPal's window, when the optional paypal.com permission is on. */
  pages: PayPalPage[];
  shipping: Invocation[];
  terminals: Invocation[];
  outcome: AttemptOutcome;
  /** How far the buyer is known to have got. */
  furthest: string;
}

export interface Model {
  pageUrl: string;
  detected: boolean;
  /** Epoch ms that timeline offsets are measured from. */
  startT: number;
  /** True when `startT` is the start of the page's navigation rather than the first captured event. */
  pageStartKnown: boolean;
  page: PageTimings;
  /** Present once a Buttons render has finished and the page's start and the SDK's load were both seen. */
  timeToButton?: TimeToButton;
  loads: SdkLoad[];
  globals: { namespace: string; generation: Generation; version?: string; keys: string[]; t: number; frameId: number }[];
  components: ComponentModel[];
  apiCalls: { namespace: string; name: string; args: Serialized[]; result?: Serialized; error?: ErrorInfo; stack: Frame[]; t: number }[];
  domElements: { kind: "message-attr" | "web-component"; tag: string; attrs: Record<string, string>; target: TargetInfo; t: number }[];
  envEvidence: { env: "sandbox" | "production"; source: string }[];
  /** Other libraries on the page that can load the SDK for the merchant (Braintree). */
  /** Sites of iframes embedded in the page (other than PayPal's own), and whether they are inspected. */
  embeddedFrames: EmbeddedFrameSite[];
  /** PayPal button frames present in inspected documents that no captured Buttons component accounts for. */
  uncapturedButtons: number;
  loaders: { library: "braintree-web"; version?: string; paypalCheckout: boolean; source: string }[];
  /** Front-end frameworks the top page is built with, as far as the page shows. */
  frameworks: FrameworkInfo[];
  env: "sandbox" | "production" | "unknown";
  envReason: string;
  generations: Generation[];
  checkoutWindows: CheckoutWindow[];
  /** Windows the page opened, by creation time (no URL). Used to time the checkout popup. */
  openedWindows: { tabId: number; t: number }[];
  paypalPages: PayPalPage[];
  attempts: CheckoutAttempt[];
  timeline: TimelineItem[];
  notes: { level: "info" | "warning"; message: string }[];
  eventCount: number;
}

/**
 * A function that only forwards its arguments somewhere else, e.g. react-paypal-js's prop proxies:
 * `function(){for(...)n[r]=arguments[r];return e[t].apply(e,n)}` or `(...a) => ref.current[k](...a)`.
 */
export function looksLikeForwarder(source: string): boolean {
  if (source.length > 400) return false;
  if (/\barguments\b/.test(source) && /\.apply\(/.test(source) && !/\bfetch\b|\bawait\b/.test(source)) return true;
  if (/^\(?\.\.\.(\w+)\)?\s*=>\s*[\w.$\[\]]+\(\.\.\.\1\)\s*;?$/.test(source.trim())) return true;
  return /\.current\b/.test(source) && source.length < 200;
}

function extractCallbacks(config: Serialized): CallbackDef[] {
  const out: CallbackDef[] = [];
  if (!isPlainSerialized(config)) return out;
  const add = (name: string, marker: { [k: string]: Serialized }) => {
    const source = String(marker.src ?? "");
    out.push({
      name,
      source,
      fnName: String(marker.name ?? ""),
      truncated: marker.truncated === true,
      looksLikeProxy: looksLikeForwarder(source),
    });
  };
  for (const [key, value] of Object.entries(config)) {
    if (isMarker(value, "fn")) add(key, value);
    else if (key === "inputEvents" && isPlainSerialized(value)) {
      for (const [innerKey, inner] of Object.entries(value)) {
        if (isMarker(inner, "fn")) add(`${key}.${innerKey}`, inner);
      }
    }
  }
  return out;
}

function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + (u.search ? "?…" : "");
  } catch {
    return url;
  }
}

function describeOutcome(outcome: string | undefined, error?: ErrorInfo): string {
  if (!outcome) return "";
  if (outcome === "threw" || outcome === "rejected") return `${outcome}: ${error?.message ?? "error"}`;
  return outcome;
}

export function buildModel(events: StoredEvent[] | PpiEvent[], pageUrl: string): Model {
  const sorted = (events as StoredEvent[])
    .map((e) => ({ ...e, frameId: e.frameId ?? 0 }))
    .sort((a, b) => a.t - b.t || a.frameId - b.frameId || a.seq - b.seq);

  // Every event carries both wall-clock time and performance.now(), which counts from the start of
  // the navigation: their difference is when the top-level page started loading.
  const firstTop = sorted.find((e) => e.isTop && Number.isFinite(e.pt) && e.pt >= 0);
  const navStart = firstTop ? firstTop.t - firstTop.pt : undefined;
  const pageStartKnown = navStart !== undefined && sorted.length > 0 && navStart <= sorted[0].t;

  const model: Model = {
    pageUrl,
    detected: false,
    startT: pageStartKnown ? navStart! : sorted.length ? sorted[0].t : 0,
    pageStartKnown,
    page: {},
    loads: [],
    globals: [],
    components: [],
    apiCalls: [],
    domElements: [],
    envEvidence: [],
    loaders: [],
    frameworks: [],
    embeddedFrames: [],
    uncapturedButtons: 0,
    checkoutWindows: [],
    openedWindows: [],
    paypalPages: [],
    attempts: [],
    env: "unknown",
    envReason: "",
    generations: [],
    timeline: [],
    notes: [],
    eventCount: sorted.length,
  };

  const loads = new Map<string, SdkLoad>();
  const components = new Map<string, ComponentModel>();
  const invocations = new Map<string, { inv: Invocation; component: ComponentModel }>();
  const methodCalls = new Map<string, MethodCall>();
  const requests = new Map<string, NetworkCall>();
  const apiCounts = new Map<string, number>();

  const offset = (t: number) => Math.max(0, Math.round(t - model.startT));
  const push = (e: StoredEvent, item: Omit<TimelineItem, "t" | "offsetMs" | "frameId">) =>
    model.timeline.push({ ...item, t: e.t, offsetMs: offset(e.t), frameId: e.frameId });
  const pushAt = (t: number, frameId: number, item: Omit<TimelineItem, "t" | "offsetMs" | "frameId">) =>
    model.timeline.push({ ...item, t, offsetMs: offset(t), frameId });
  if (pageStartKnown) pushAt(model.startT, 0, { kind: "page", title: "Page started loading", detail: pageUrl });

  // Components first: a request can be attributed to a component after the fact (carrying its own,
  // earlier, timestamp), so it may sort before the event that created the component.
  for (const e of sorted) {
    if (e.type !== "component-create") continue;
    const n = (apiCounts.get(e.api) ?? 0) + 1;
    apiCounts.set(e.api, n);
    const uid = `${e.frameId}:${e.componentId}`;
    components.set(uid, {
      uid,
      label: `${e.api} #${n}`,
      detector: e.detector,
      frameId: e.frameId,
      frameUrl: e.frameUrl,
      parentUid: e.parentId !== undefined ? `${e.frameId}:${e.parentId}` : undefined,
      api: e.api,
      generation: e.generation,
      namespace: e.namespace,
      config: e.config,
      callbacks: extractCallbacks(e.config),
      stack: e.stack,
      callSite: e.stack[0],
      t: e.t,
      createError: e.error,
      methods: [],
      invocations: [],
      network: [],
    });
  }

  const frameEvidence = new Map<number, { sites: { site: string; count: number }[]; paypalButtons: number }>();
  for (const e of sorted) {
    const key = (id: number | string) => `${e.frameId}:${id}`;
    switch (e.type) {
      case "sdk-script": {
        const load: SdkLoad = {
          id: key(e.scriptId),
          detector: e.detector,
          frameId: e.frameId,
          frameUrl: e.frameUrl,
          isTop: e.isTop,
          src: e.src,
          attrs: e.attrs,
          insertedBy: e.insertedBy,
          async: e.async,
          defer: e.defer,
          inHead: e.inHead,
          t: e.t,
          stack: e.stack?.length ? e.stack : undefined,
          softNavigation: e.softNavigation,
          afterInteraction: e.afterInteraction,
          parsed: parseSdkUrl(e.src, e.attrs),
        };
        loads.set(load.id, load);
        model.loads.push(load);
        push(e, {
          kind: "sdk-script",
          title: `SDK script ${e.insertedBy === "dynamic" ? "inserted by script" : "found in HTML"} (${load.parsed.generation})`,
          detail: e.src,
        });
        break;
      }
      case "sdk-script-loaded": {
        const load = loads.get(key(e.scriptId));
        if (load) {
          load.loaded = e.ok;
          load.loadMs = e.durationMs;
          load.loadedT = e.t;
          // Resource Timing values count from the start of the emitting frame's navigation.
          const frameStart = e.t - e.pt;
          if (e.fetchStartPt !== undefined) {
            load.fetchStartT = frameStart + e.fetchStartPt;
            pushAt(load.fetchStartT, e.frameId, { kind: "sdk-download", title: "SDK script download started", detail: load.src });
          }
          if (e.responseEndPt !== undefined) {
            load.responseEndT = frameStart + e.responseEndPt;
            pushAt(load.responseEndT, e.frameId, {
              kind: "sdk-download",
              title: "SDK script downloaded",
              detail: load.src,
              durationMs: e.fetchStartPt !== undefined ? Math.round(e.responseEndPt - e.fetchStartPt) : undefined,
            });
          }
        }
        push(e, {
          kind: "sdk-loaded",
          title: e.ok ? "SDK script finished running" : "SDK script failed to load",
          level: e.ok ? undefined : "error",
          durationMs: e.durationMs,
          detail: load?.src,
        });
        break;
      }
      case "sdk-global": {
        model.globals.push({
          namespace: e.namespace,
          generation: e.generation,
          version: e.version,
          keys: e.keys,
          t: e.t,
          frameId: e.frameId,
        });
        push(e, {
          kind: "sdk-global",
          title: `${globalRef(e.namespace)} ready (${e.generation}${e.version ? " " + e.version : ""})`,
          detail: e.keys.join(", "),
        });
        break;
      }
      case "component-create": {
        const component = components.get(key(e.componentId))!;
        model.components.push(component);
        push(e, {
          kind: "create",
          title: `${e.namespace}.${e.api}() → ${component.label}`,
          detail: component.callbacks.length ? `callbacks: ${component.callbacks.map((c) => c.name).join(", ")}` : undefined,
          componentUid: component.uid,
        });
        break;
      }
      case "component-method": {
        const component = components.get(key(e.componentId));
        if (!component) break;
        const call: MethodCall = {
          callId: e.callId,
          method: e.method,
          args: e.args,
          target: e.target,
          stack: e.stack,
          t: e.t,
        };
        component.methods.push(call);
        methodCalls.set(key(e.callId), call);
        let detail: string | undefined;
        let level: TimelineItem["level"];
        if (e.target) {
          detail = `target ${e.target.selector || "(none)"}`;
          if (!e.target.exists) {
            detail += " — not found";
            level = "error";
          } else if (e.target.visible === false) {
            detail += ` — hidden (${e.target.hiddenReason})`;
            level = "warning";
          }
        }
        push(e, { kind: "method", title: `${component.label}.${e.method}()`, detail, level, componentUid: component.uid });
        break;
      }
      case "component-method-result": {
        const component = components.get(key(e.componentId));
        if (!component) break;
        const failed = e.outcome === "threw" || e.outcome === "rejected";
        if (e.method === "(create)") {
          component.createError = e.error;
          push(e, {
            kind: "create",
            title: `${component.label} failed to create`,
            detail: e.error?.message,
            level: "error",
            componentUid: component.uid,
          });
          break;
        }
        const call = methodCalls.get(key(e.callId));
        if (call) {
          call.outcome = e.outcome;
          call.value = e.value;
          call.error = e.error;
          call.durationMs = e.durationMs;
        }
        if (failed || e.durationMs > 5) {
          push(e, {
            kind: "method",
            title: `${component.label}.${e.method}() ${describeOutcome(e.outcome, e.error)}`,
            level: failed ? "error" : undefined,
            durationMs: e.durationMs,
            componentUid: component.uid,
          });
        }
        break;
      }
      case "callback-start": {
        const component = components.get(key(e.componentId));
        if (!component) break;
        const inv: Invocation = { id: e.invocationId, name: e.name, args: e.args, t: e.t, actionCalls: [], network: [] };
        component.invocations.push(inv);
        invocations.set(key(e.invocationId), { inv, component });
        push(e, { kind: "callback", title: `${component.label} → ${e.name} called`, componentUid: component.uid });
        break;
      }
      case "callback-end": {
        const found = invocations.get(key(e.invocationId));
        if (!found) break;
        const { inv, component } = found;
        inv.outcome = e.outcome;
        inv.wasAsync = e.wasAsync;
        inv.value = e.value;
        inv.error = e.error;
        inv.durationMs = e.durationMs;
        const failed = e.outcome === "threw" || e.outcome === "rejected";
        let detail: string | undefined;
        if (failed) detail = e.error?.message;
        else if (typeof e.value === "string") detail = `→ "${e.value}"`;
        push(e, {
          kind: "callback",
          title: `${component.label} → ${e.name} ${failed ? e.outcome : e.wasAsync ? "resolved" : "returned"}`,
          detail,
          level: failed ? "error" : undefined,
          durationMs: e.durationMs,
          componentUid: component.uid,
        });
        break;
      }
      case "action-call": {
        const found = invocations.get(key(e.invocationId));
        if (!found) break;
        found.inv.actionCalls.push({ path: e.path, args: e.args, t: e.t });
        push(e, {
          kind: "action",
          title: `${found.component.label} → ${e.callback}: actions.${e.path}()`,
          componentUid: found.component.uid,
        });
        break;
      }
      case "network": {
        const id = key(e.requestId);
        let call = requests.get(id);
        const component = e.componentId !== undefined ? components.get(key(e.componentId)) : undefined;
        if (!call) {
          call = {
            requestId: e.requestId,
            api: e.api,
            method: e.method,
            url: e.url,
            attribution: e.attribution,
            callback: e.callback,
            t: e.t,
            stack: e.stack,
            finished: false,
          };
          requests.set(id, call);
          const inv = e.invocationId !== undefined ? invocations.get(key(e.invocationId)) : undefined;
          if (inv) inv.inv.network.push(call);
          else if (component) component.network.push(call);
        }
        if (e.requestBody !== undefined) call.requestBody = e.requestBody;
        if (e.phase === "start") {
          push(e, {
            kind: "network",
            title: `${e.method} ${shortUrl(e.url)}`,
            detail: `${e.callback ? `during ${e.callback}` : ""}${e.attribution === "sync" ? "" : " (attributed by timing)"}`.trim(),
            componentUid: component?.uid,
          });
        } else {
          call.finished = true;
          call.status = e.status;
          call.ok = e.ok;
          call.durationMs = e.durationMs;
          call.error = e.error;
          if (e.responseBody !== undefined) call.responseBody = e.responseBody;
          const failed = !!e.error || (e.status !== undefined && e.status >= 400);
          push(e, {
            kind: "network",
            title: `${e.method} ${shortUrl(e.url)} → ${e.error ? "failed" : e.status}`,
            detail: e.error,
            level: failed ? "error" : undefined,
            durationMs: e.durationMs,
            componentUid: component?.uid,
          });
        }
        break;
      }
      case "api-call": {
        model.apiCalls.push({
          namespace: e.namespace,
          name: e.name,
          args: e.args,
          result: e.result,
          error: e.error,
          stack: e.stack,
          t: e.t,
        });
        push(e, { kind: "api", title: `${e.namespace}.${e.name}()`, level: e.error ? "error" : undefined });
        break;
      }
      case "dom-element": {
        model.domElements.push({ kind: e.kind, tag: e.tag, attrs: e.attrs, target: e.target, t: e.t });
        push(e, {
          kind: "dom",
          title: e.kind === "message-attr" ? "Pay Later message element (data-pp-message)" : `<${e.tag}> web component`,
          detail: e.target.selector,
        });
        break;
      }
      case "frame-evidence": {
        frameEvidence.set(e.frameId, { sites: e.sites, paypalButtons: e.paypalButtons });
        break;
      }
      case "env-evidence": {
        model.envEvidence.push({ env: e.env, source: e.source });
        break;
      }
      case "checkout-window": {
        const id = key(e.windowId);
        let w = model.checkoutWindows.find((x) => x.id === id);
        // The timeline items are added after the attempts are built, once the opening time is settled.
        if (e.phase === "open" && !w) {
          w = { id, frameId: e.frameId, openT: e.t, overlayT: e.t, context: e.context };
          model.checkoutWindows.push(w);
        } else if (w) {
          w.context ??= e.context;
          if (e.phase === "close") w.closeT = e.t;
        }
        break;
      }
      case "window-opened": {
        model.openedWindows.push({ tabId: e.windowTabId, t: e.t });
        break;
      }
      case "paypal-page": {
        model.paypalPages.push({ windowTabId: e.windowTabId, t: e.t, phase: e.phase, host: e.host, path: e.path, errorCode: e.errorCode, title: e.title });
        if (e.phase === "navigated") {
          push(e, {
            kind: "paypal-page",
            title: `PayPal window → ${e.path ?? ""}${e.errorCode ? ` (error code ${e.errorCode})` : ""}`,
            detail: [e.host, e.title].filter(Boolean).join(" · ") || undefined,
            level: e.errorCode || /error/i.test(e.path ?? "") ? "error" : undefined,
          });
        } else if (e.phase === "closed") {
          push(e, { kind: "paypal-page", title: "PayPal window closed (tab)" });
        }
        break;
      }
      case "loader-evidence": {
        const existing = model.loaders.find((l) => l.library === e.library);
        if (existing) {
          existing.paypalCheckout ||= e.paypalCheckout;
          existing.version ??= e.version;
        } else model.loaders.push({ library: e.library, version: e.version, paypalCheckout: e.paypalCheckout, source: e.source });
        break;
      }
      case "framework-evidence": {
        // A framework inside an embedded frame says nothing about the merchant's page.
        if (!e.isTop) break;
        const existing = model.frameworks.find((f) => f.id === e.framework.id);
        if (existing) existing.version ??= e.framework.version;
        else model.frameworks.push({ ...e.framework });
        break;
      }
      case "page-timing": {
        // Sorted by time, so a revised largest paint replaces the earlier one.
        if (e.isTop) model.page[MILESTONES[e.milestone].key] = e.t;
        break;
      }
      case "note": {
        model.notes.push({ level: e.level, message: e.message });
        push(e, { kind: "note", title: e.message, level: e.level === "warning" ? "warning" : undefined });
        break;
      }
    }
  }

  model.detected =
    model.loads.length > 0 || model.components.length > 0 || model.globals.length > 0 || model.domElements.length > 0;

  const gens = new Set<Generation>();
  for (const l of model.loads) if (l.parsed.generation !== "unknown") gens.add(l.parsed.generation);
  for (const g of model.globals) if (g.generation !== "unknown") gens.add(g.generation);
  for (const c of model.components) if (c.generation !== "unknown") gens.add(c.generation);
  model.generations = Array.from(gens).sort();

  const sandboxEvidence = model.envEvidence.find((x) => x.env === "sandbox");
  const productionEvidence = model.envEvidence.find((x) => x.env === "production");
  const sandboxLoad = model.loads.find((l) => l.parsed.env === "sandbox");
  const productionLoad = model.loads.find((l) => l.parsed.env === "production");
  if (sandboxLoad) {
    model.env = "sandbox";
    model.envReason = sandboxLoad.parsed.envReason;
  } else if (sandboxEvidence) {
    model.env = "sandbox";
    model.envReason = `the SDK made a ${sandboxEvidence.source}`;
  } else if (productionLoad) {
    model.env = "production";
    model.envReason = productionLoad.parsed.envReason;
  } else if (productionEvidence) {
    model.env = "production";
    model.envReason = `the SDK rendered an ${productionEvidence.source}`;
  } else if (model.loads.length) {
    model.envReason = "a real client ID is used and nothing on the page shows which environment it belongs to yet";
  }

  // Embedded frames: which sites the page embeds, and which of them are being inspected.
  const inspectedSites = new Set<string>();
  for (const e of sorted) {
    const site = siteKey(e.frameUrl);
    if (site) inspectedSites.add(site);
  }
  const pageSite = siteKey(pageUrl) ?? "";
  const frameSites = new Map<string, number>();
  for (const [frameId, evidence] of frameEvidence) {
    for (const s of evidence.sites) frameSites.set(s.site, Math.max(frameSites.get(s.site) ?? 0, s.count));
    const captured = model.components.filter((c) => c.frameId === frameId && c.api === "Buttons").length;
    model.uncapturedButtons += Math.max(0, evidence.paypalButtons - captured);
  }
  model.embeddedFrames = Array.from(frameSites, ([site, count]) => ({
    site,
    count,
    inspected: inspectedSites.has(site),
    related: !!pageSite && baseDomain(site) === baseDomain(pageSite),
  })).sort((a, b) => Number(b.related) - Number(a.related) || a.site.localeCompare(b.site));

  model.attempts = buildAttempts(model);

  for (const w of model.checkoutWindows) {
    const shown = w.context ? `shown as ${w.context === "iframe" ? "an in-page overlay (iframe)" : `a ${w.context}`}` : undefined;
    const lag = Math.round(w.overlayT - w.openT);
    const overlay = lag >= OVERLAY_LAG_WORTH_SAYING_MS ? `PayPal's overlay appeared on the page ${lag} ms later` : undefined;
    pushAt(w.openT, w.frameId, { kind: "checkout", title: "PayPal checkout window opened", detail: [shown, overlay].filter(Boolean).join(" — ") || undefined });
    if (w.closeT !== undefined) pushAt(w.closeT, w.frameId, { kind: "checkout", title: "PayPal checkout window closed", durationMs: Math.round(w.closeT - w.openT) });
  }

  if (pageStartKnown) {
    for (const { key, title } of Object.values(MILESTONES)) {
      const t = model.page[key];
      if (t !== undefined) pushAt(t, 0, { kind: "page", title });
    }
    model.timeToButton = buildTimeToButton(model);
  }

  // Download times come from the browser's records and predate the event that reported them.
  model.timeline.sort((a, b) => a.t - b.t);
  return model;
}

// -------------------------------------------------------------------------------------------
// Helpers shared by rules, summary and UI
// -------------------------------------------------------------------------------------------

const MILESTONES: Record<PageMilestone, { key: keyof PageTimings; title: string }> = {
  "response-start": { key: "responseStartT", title: "First byte of the page received" },
  "first-contentful-paint": { key: "firstContentfulPaintT", title: "First contentful paint" },
  "dom-content-loaded": { key: "domContentLoadedT", title: "DOMContentLoaded" },
  "largest-contentful-paint": { key: "largestContentfulPaintT", title: "Largest contentful paint" },
  load: { key: "loadT", title: "Page load event" },
};

/**
 * Splits the wait for the first rendered button into what the page did and what the SDK did:
 * page start → SDK requested → SDK ready → render() called → render() resolved.
 */
function buildTimeToButton(model: Model): TimeToButton | undefined {
  let first: { component: ComponentModel; call: MethodCall; endT: number } | undefined;
  for (const component of model.components) {
    if (component.api !== "Buttons") continue;
    for (const call of renders(component)) {
      if (call.outcome !== "resolved" || call.durationMs === undefined) continue;
      const endT = call.t + call.durationMs;
      if (!first || endT < first.endT) first = { component, call, endT };
    }
  }
  if (!first) return undefined;
  const { component, call } = first;
  // The load whose SDK the button came from: the last one in its frame that was ready by then.
  const load = model.loads
    .filter((l) => l.frameId === component.frameId && l.parsed.generation === component.generation && l.loadedT !== undefined && l.loadedT <= call.t)
    .pop();
  // A script that was there before the inspector started has no known request time; a route change
  // without a reload has no page start to measure from.
  if (!load || load.insertedBy === "existing" || load.softNavigation) return undefined;
  // A script in the HTML can be fetched by the browser's preloader before the parser reaches it.
  const requestedT = Math.min(load.t, load.fetchStartT ?? load.t);
  const span = (from: number, to: number) => Math.max(0, Math.round(to - from));
  const download =
    load.fetchStartT !== undefined && load.responseEndT !== undefined ? `${span(load.fetchStartT, load.responseEndT)} ms of it downloading` : undefined;
  const phases: ButtonPhase[] = [
    {
      id: "before-request",
      label: "Before the SDK was requested",
      ms: span(model.startT, requestedT),
      note: load.insertedBy === "dynamic" ? "the page's own code, up to the point it adds the script" : "the HTML, up to the script tag",
    },
    { id: "sdk-load", label: "SDK download and start-up", ms: span(requestedT, load.loadedT!), note: download },
    { id: "page-setup", label: "SDK ready → render() called", ms: span(load.loadedT!, call.t), note: "the page's own code" },
    { id: "render", label: "render() → button ready", ms: Math.round(call.durationMs!), note: "PayPal's button frame loading" },
  ];
  return {
    componentUid: component.uid,
    componentLabel: component.label,
    loadId: load.id,
    totalMs: phases.reduce((sum, p) => sum + p.ms, 0),
    phases,
  };
}

const ATTEMPT_START = /^(onClick|createOrder|createSubscription|createBillingAgreement|createVaultSetupToken)$/;
const ATTEMPT_END = /^(onApprove|onCancel|onError)$/;
const failed = (inv: Invocation | undefined) => inv?.outcome === "threw" || inv?.outcome === "rejected";

/** Groups callbacks, the checkout window and PayPal's pages into checkout attempts. */
/** The popup opens at the click, which can be a moment before the first callback of the attempt. */
const POPUP_BEFORE_ATTEMPT_MS = 2_000;
/** The service worker and the page stamp their events separately. */
const CLOCK_SLACK_MS = 250;
/** Below this the overlay and the popup are, to a reader, the same moment. */
const OVERLAY_LAG_WORTH_SAYING_MS = 250;

function buildAttempts(model: Model): CheckoutAttempt[] {
  const attempts: CheckoutAttempt[] = [];
  for (const component of model.components) {
    type Step = { t: number; name: string; inv?: Invocation };
    const steps: Step[] = component.invocations.map((inv) => ({ t: inv.t, name: inv.name.split(".").pop()!, inv }));
    // v6: a session's start() begins an attempt.
    for (const m of component.methods) if (m.method === "start") steps.push({ t: m.t, name: "start" });
    steps.sort((a, b) => a.t - b.t);

    let current: CheckoutAttempt | undefined;
    const begin = (t: number): CheckoutAttempt => {
      current = {
        id: 0,
        componentUid: component.uid,
        componentLabel: component.label,
        frameId: component.frameId,
        startT: t,
        pages: [],
        shipping: [],
        terminals: [],
        outcome: "in-progress",
        furthest: "",
      };
      attempts.push(current);
      return current;
    };
    for (const step of steps) {
      const isClick = step.name === "onClick" || step.name === "start";
      if (isClick || ATTEMPT_START.test(step.name)) {
        const fresh = !current || current.terminals.length > 0 || (isClick ? !!(current.click || current.create) : !!current.create);
        const attempt = fresh ? begin(step.t) : current!;
        if (step.name === "onClick") attempt.click = step.inv;
        else if (step.inv) attempt.create = step.inv;
      } else if (ATTEMPT_END.test(step.name) && step.inv) {
        (current ?? begin(step.t)).terminals.push(step.inv);
      } else if (/^onShipping/.test(step.name) && step.inv) {
        (current ?? begin(step.t)).shipping.push(step.inv);
      }
    }
  }
  attempts.sort((a, b) => a.startT - b.startT);
  attempts.forEach((a, i) => (a.id = i + 1));

  // The popup opens at the click, a moment before createOrder is called: allow the attempt to
  // start a little after its window.
  const owner = (t: number, taken: (a: CheckoutAttempt) => boolean, frameId?: number): CheckoutAttempt | undefined => {
    let best: CheckoutAttempt | undefined;
    for (const a of attempts) {
      if (taken(a) || (frameId !== undefined && a.frameId !== frameId)) continue;
      if (a.startT > t + 10_000) continue;
      const end = a.terminals.length ? a.terminals[a.terminals.length - 1].t + 2_000 : Infinity;
      if (end < t) continue;
      if (!best || Math.abs(a.startT - t) < Math.abs(best.startT - t)) best = a;
    }
    return best;
  };
  for (const w of model.checkoutWindows) {
    const a = owner(w.openT, (x) => !!x.window, w.frameId);
    if (a) a.window = w;
  }
  const groups = new Map<number, PayPalPage[]>();
  for (const page of model.paypalPages) {
    const list = groups.get(page.windowTabId) ?? [];
    list.push(page);
    groups.set(page.windowTabId, list);
  }
  for (const pages of groups.values()) {
    const a = owner(pages[0].t, (x) => x.pages.length > 0);
    if (a) a.pages.push(...pages);
  }

  // The overlay the page shows can trail the popup by seconds (it has been seen to wait for
  // createOrder), so a popup's opening time is the moment Chrome created its window: the one whose
  // PayPal pages were followed, otherwise the first the page opened between the click and the overlay.
  const claimed = new Set<number>();
  for (const a of attempts) {
    const w = a.window;
    if (!w || w.context === "iframe") continue;
    const inRange = model.openedWindows.filter((o) => !claimed.has(o.tabId) && o.t >= a.startT - POPUP_BEFORE_ATTEMPT_MS && o.t <= w.overlayT + CLOCK_SLACK_MS);
    const opened = inRange.find((o) => o.tabId === a.pages[0]?.windowTabId) ?? inRange[0];
    if (!opened) continue;
    claimed.add(opened.tabId);
    w.openT = Math.min(opened.t, w.overlayT);
  }

  for (const a of attempts) {
    const names = a.terminals.map((t) => t.name.split(".").pop());
    const approve = a.terminals.find((t) => t.name.endsWith("onApprove"));
    const tabClosed = a.pages.find((p) => p.phase === "closed");
    if (approve) a.outcome = names.includes("onError") || failed(approve) ? "approved-then-error" : "approved";
    else if (names.includes("onError")) a.outcome = "error";
    else if (names.includes("onCancel")) a.outcome = "cancelled";
    else if (failed(a.create)) a.outcome = "create-failed";
    else if (a.click?.actionCalls.some((c) => c.path === "reject") && !a.create) a.outcome = "stopped-by-page";
    else if (a.window?.closeT !== undefined || tabClosed) a.outcome = "abandoned";

    if (typeof a.create?.value === "string") a.orderId = a.create.value;
    const last = a.terminals[a.terminals.length - 1];
    a.endT = last ? last.t + (last.durationMs ?? 0) : (a.window?.closeT ?? tabClosed?.t);

    const visited = a.pages.filter((p) => p.phase === "navigated" && p.path);
    const lastPage = visited[visited.length - 1];
    if (approve) a.furthest = "The buyer approved the payment.";
    else if (lastPage) a.furthest = `Last PayPal page: ${lastPage.path}${lastPage.errorCode ? ` (error code ${lastPage.errorCode})` : ""}${lastPage.title ? ` — "${lastPage.title}"` : ""}.`;
    else if (a.shipping.length) a.furthest = "The buyer logged in and reached the review step (a shipping callback fired).";
    else if (a.window) a.furthest = "The PayPal window opened. No shipping callback fired, so the buyer most likely did not get past login.";
    else if (a.outcome === "create-failed") a.furthest = "The order could not be created, so checkout never started.";
    else if (a.create) a.furthest = "The order was created; no PayPal window was seen opening.";
    else a.furthest = "";
  }
  return attempts;
}

export interface SdkLoader {
  /** `page`: the merchant's own HTML or script. */
  library: "braintree-web" | "react-paypal-js" | "paypal-js" | "page";
  name: string;
  /** `certain`: the script is tagged by the library. `likely`: inferred from what else is on the page. */
  confidence: "certain" | "likely";
  reason: string;
}

/** What put an SDK script on the page: a loader library, or the merchant's own HTML / script. */
export function sdkLoader(model: Model, load: SdkLoad): SdkLoader {
  const source = load.attrs["data-sdk-integration-source"];
  switch (load.parsed.wrapper) {
    case "braintree-web":
      return {
        library: "braintree-web",
        name: "Braintree Web SDK",
        confidence: "certain",
        reason: `the script is tagged data-sdk-integration-source="${source}", which Braintree's paypalCheckout.loadPayPalSDK() sets`,
      };
    case "react-paypal-js":
      return { library: "react-paypal-js", name: "react-paypal-js", confidence: "certain", reason: "the script carries react-paypal-js's attributes" };
    case "paypal-js":
      return { library: "paypal-js", name: "paypal-js", confidence: "certain", reason: "the script carries the paypal-js loader's attributes" };
  }
  const braintree = model.loaders.find((l) => l.library === "braintree-web" && l.paypalCheckout);
  if (braintree && load.insertedBy === "dynamic" && load.parsed.generation === "v5") {
    return {
      library: "braintree-web",
      name: "Braintree Web SDK",
      confidence: "likely",
      reason: `the script was inserted by script and Braintree's PayPal Checkout component${braintree.version ? ` (${braintree.version})` : ""} is on the page; the script is not tagged, as with older Braintree versions, so the page's own code could also have inserted it`,
    };
  }
  return load.insertedBy === "dynamic"
    ? { library: "page", name: "the page's own script", confidence: "certain", reason: "inserted by script, with no loader library's attributes" }
    : { library: "page", name: "the page's HTML", confidence: "certain", reason: "a script tag written in the HTML" };
}

export function v5Loads(model: Model): SdkLoad[] {
  return model.loads.filter((l) => l.parsed.generation === "v5");
}

export function topLevelLoads(model: Model): SdkLoad[] {
  return model.loads.filter((l) => l.isTop);
}

export function renders(component: ComponentModel): MethodCall[] {
  return component.methods.filter((m) => m.method === "render" || m.method.endsWith(".render"));
}

export function hasCallback(component: ComponentModel, name: string): boolean {
  return component.callbacks.some((c) => c.name === name);
}

export function allInvocations(model: Model): { component: ComponentModel; inv: Invocation }[] {
  const out: { component: ComponentModel; inv: Invocation }[] = [];
  for (const component of model.components) for (const inv of component.invocations) out.push({ component, inv });
  return out;
}

export function allNetwork(component: ComponentModel): NetworkCall[] {
  return [...component.network, ...component.invocations.flatMap((i) => i.network)];
}

/** Heuristic: a live merchant site rather than localhost / a dev or staging host. */
export function isProductionHost(pageUrl: string): boolean {
  let host: string;
  try {
    const url = new URL(pageUrl);
    if (url.protocol === "file:") return false;
    host = url.hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host === "[::1]") return false;
  if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0)/.test(host)) return false;
  if (/\.(local|test|internal|example|invalid|lan)$/.test(host)) return false;
  if (/(^|[.-])(dev|develop|development|staging|stage|stg|qa|uat|test|testing|sandbox|preprod|pre-prod|preview|demo|beta|local|ngrok|ngrok-free)([.-]|$)/.test(host)) return false;
  if (/\.(ngrok\.io|ngrok-free\.app|vercel\.app|netlify\.app|herokuapp\.com|pages\.dev|glitch\.me|codesandbox\.io|stackblitz\.io|web\.app|github\.io)$/.test(host)) return false;
  return true;
}
