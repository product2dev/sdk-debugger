import type {
  EventPayload,
  Frame,
  MainMessage,
  PageMilestone,
  PpiEvent,
  RelayMessage,
  Settings,
  TargetInfo,
} from "../shared/events";
import { DEFAULT_SETTINGS, MSG_MAIN, MSG_RELAY } from "../shared/events";
import { describeElement, scrubBody, serialize, serializeError } from "../shared/serialize";
import { pageFrames, parseStack } from "../shared/stack";
import type { CallbackOptions, DetectorHooks, HookContext, ObservedScript } from "../detectors/types";

/**
 * Instrumentation core. Runs in the page's MAIN world at document_start.
 *
 * Rules this file lives by:
 *  - never throw into page code: every observation is wrapped in try/catch;
 *  - never change what page code sees: same return values, same errors, same `this`;
 *  - never touch a request or response: network calls are only observed.
 */

type Call = (thisArg: unknown, args: unknown[]) => unknown;
type Handler = (call: Call, thisArg: unknown, args: unknown[]) => unknown;

interface Invocation {
  id: number;
  componentId: number;
  name: string;
  detector: string;
  startedAt: number;
}

interface RecentRequest {
  requestId: number;
  api: "fetch" | "xhr";
  method: string;
  url: string;
  startedAt: number;
  startPt: number;
  startT: number;
  endedAt?: number;
  status?: number;
  ok?: boolean;
  error?: string;
  stack: Frame[];
  adopted?: { componentId: number; label: string; detector: string };
}

const MAX_BUFFER = 5000;
const BODY_LIMIT = 8000;

export function startInstrumentation(hooksList: DetectorHooks[], win: Window & typeof globalThis = window): void {
  const FLAG = "__ppi_installed__";
  if ((win as any)[FLAG]) return;
  try {
    Object.defineProperty(win, FLAG, { value: true, enumerable: false, configurable: false, writable: false });
  } catch {
    return;
  }

  const doc = win.document;
  const perf = win.performance;
  const NativeError = win.Error;
  const nativeSetTimeout = win.setTimeout.bind(win);
  const nativePostMessage = win.postMessage.bind(win);
  const isTop = (() => {
    try {
      return win.top === win;
    } catch {
      return false;
    }
  })();

  // ------------------------------------------------------------------------------------------
  // Event bus
  // ------------------------------------------------------------------------------------------

  let seq = 0;
  let idCounter = 0;
  let relayReady = false;
  let settings: Settings = { ...DEFAULT_SETTINGS };
  let queue: PpiEvent[] = [];
  let flushScheduled = false;

  const nextId = () => ++idCounter;

  /**
   * The page's own load milestones say nothing without an SDK to measure against, so they are held
   * back until a detector reports something: a page with no SDK on it sends no events at all.
   */
  let sdkSeen = false;
  let heldTimings: { detector: string; payload: EventPayload; at?: { t: number; pt: number } }[] = [];

  function emitFor(detector: string, payload: EventPayload, at?: { t: number; pt: number }): void {
    try {
      if (!sdkSeen) {
        if (payload.type === "page-timing") {
          if (heldTimings.length < 20) heldTimings.push({ detector, payload, at });
          return;
        }
        sdkSeen = true;
        const held = heldTimings;
        heldTimings = [];
        for (const h of held) emitFor(h.detector, h.payload, h.at);
      }
      const event = {
        ...payload,
        seq: ++seq,
        t: at ? at.t : Date.now(),
        pt: at ? at.pt : perf.now(),
        detector: payload.detector ?? detector,
        frameUrl: win.location.href,
        isTop,
      } as PpiEvent;
      if (queue.length >= MAX_BUFFER) return;
      queue.push(event);
      scheduleFlush();
    } catch {
      /* never break the page */
    }
  }

  function scheduleFlush(): void {
    if (flushScheduled || !relayReady) return;
    flushScheduled = true;
    nativeSetTimeout(flush, 30);
  }

  function flush(): void {
    flushScheduled = false;
    if (!relayReady || queue.length === 0) return;
    const events = queue;
    queue = [];
    post({ source: MSG_MAIN, kind: "events", events });
  }

  function post(message: MainMessage): void {
    try {
      const origin = win.location.origin && win.location.origin !== "null" ? win.location.origin : "*";
      nativePostMessage(message, origin);
    } catch {
      try {
        // Something in the batch could not be cloned; send what can be.
        nativePostMessage(JSON.parse(JSON.stringify(message)), "*");
      } catch {
        /* drop */
      }
    }
  }

  win.addEventListener("message", (e: MessageEvent) => {
    if (e.source !== win) return;
    const data = e.data as RelayMessage | undefined;
    if (!data || data.source !== MSG_RELAY || data.kind !== "ready") return;
    settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
    relayReady = true;
    flush();
  });
  post({ source: MSG_MAIN, kind: "hello" });
  win.addEventListener("pagehide", flush);

  // ------------------------------------------------------------------------------------------
  // Stack capture
  // ------------------------------------------------------------------------------------------

  function captureStack(): Frame[] {
    const ErrorCtor = NativeError as ErrorConstructor & { stackTraceLimit?: number };
    const previous = ErrorCtor.stackTraceLimit;
    try {
      ErrorCtor.stackTraceLimit = 40;
      const stack = new ErrorCtor().stack;
      return pageFrames(parseStack(stack)).slice(0, 12);
    } catch {
      return [];
    } finally {
      try {
        ErrorCtor.stackTraceLimit = previous;
      } catch {
        /* ignore */
      }
    }
  }

  // ------------------------------------------------------------------------------------------
  // Function wrapping
  // ------------------------------------------------------------------------------------------

  const wrapperToOriginal = new WeakMap<Function, Function>();
  const originalToWrapper = new WeakMap<Function, Function>();
  /** Callback wrappers are per component, so they are cached separately. */
  const callbackWrappers = new WeakMap<Function, Map<string, Function>>();

  function unwrap(fn: Function): Function {
    let current = fn;
    for (let i = 0; i < 5; i++) {
      const original = wrapperToOriginal.get(current);
      if (!original) break;
      current = original;
    }
    return current;
  }

  function makeProxy<F extends Function>(fn: F, handler: Handler): F {
    const proxy: F = new Proxy(fn as any, {
      apply(target: any, thisArg: unknown, args: unknown[]): unknown {
        return handler((t, a) => Reflect.apply(target, t, a), thisArg, args);
      },
      construct(target: any, args: unknown[], newTarget: any): object {
        // `new paypal.Buttons()` is unusual, but must keep working.
        return handler(
          (_t, a) => Reflect.construct(target, a, newTarget === proxy ? target : newTarget),
          undefined,
          args,
        ) as object;
      },
    }) as F;
    wrapperToOriginal.set(proxy, fn);
    return proxy as F;
  }

  function wrapFunction<F extends Function>(fn: F, handler: Handler): F {
    if (wrapperToOriginal.has(fn)) return fn;
    const existing = originalToWrapper.get(fn);
    if (existing) return existing as F;
    const proxy = makeProxy(fn, handler);
    originalToWrapper.set(fn, proxy);
    return proxy;
  }

  function isWrapped(fn: unknown): boolean {
    return typeof fn === "function" && wrapperToOriginal.has(fn);
  }

  function wrapMethod(obj: object, key: string, handler: Handler): boolean {
    try {
      const current = (obj as any)[key];
      if (typeof current !== "function") return false;
      if (wrapperToOriginal.has(current)) return true;
      const wrapped = makeProxy(current, handler);
      const own = Object.getOwnPropertyDescriptor(obj, key);
      if (own) {
        if ("value" in own) {
          if (own.writable) {
            (obj as any)[key] = wrapped;
          } else if (own.configurable) {
            Object.defineProperty(obj, key, { ...own, value: wrapped });
          } else {
            return false;
          }
        } else if (own.configurable) {
          // Accessor: keep it an accessor, wrap whatever it returns.
          const getter = own.get;
          Object.defineProperty(obj, key, {
            ...own,
            get(this: unknown) {
              const value = getter ? getter.call(this) : undefined;
              return value === current ? wrapped : value;
            },
          });
        } else {
          return false;
        }
      } else {
        // Inherited method: shadow it on the instance.
        if (!Object.isExtensible(obj)) return false;
        Object.defineProperty(obj, key, { value: wrapped, writable: true, configurable: true, enumerable: false });
      }
      return (obj as any)[key] === wrapped;
    } catch {
      return false;
    }
  }

  function isThenable(value: unknown): value is PromiseLike<unknown> {
    try {
      return (
        value !== null &&
        (typeof value === "object" || typeof value === "function") &&
        typeof (value as any).then === "function"
      );
    } catch {
      return false;
    }
  }

  /**
   * Observing a promise that is handed back to page code, without changing whether its rejection
   * is reported as unhandled. There are two cases:
   *
   *  - The promise is a native one created by a cross-origin script loaded without CORS (the
   *    normal case for an SDK). Chrome never reports those rejections ("muted errors"), so the
   *    original is returned and a side handler is attached: still nothing is reported.
   *  - Anything else (same-origin code, or a non-native promise such as zoid's ZalgoPromise, which
   *    does its own unhandled-rejection reporting). A side handler would mark the rejection as
   *    handled and hide the error, so the caller gets a promise derived with the original's own
   *    `then`, which rejects with the same reason and is reported exactly as the original would be.
   */
  function isNativePromise(value: unknown): boolean {
    try {
      return value instanceof win.Promise && Object.getPrototypeOf(value) === win.Promise.prototype;
    } catch {
      return false;
    }
  }

  function isCrossOrigin(url: string | undefined): boolean {
    if (!url) return false;
    try {
      return new URL(url, doc.baseURI).origin !== win.location.origin;
    } catch {
      return false;
    }
  }

  function observeReturned<T>(value: T, muted: boolean, onOk: (v: unknown) => void, onErr: (e: unknown) => void): T {
    if (!isThenable(value)) return value;
    if (muted && isNativePromise(value)) {
      observeForSdk(value, onOk, onErr);
      return value;
    }
    return observeForCaller(value, onOk, onErr);
  }

  function observeForCaller<T>(value: T, onOk: (v: unknown) => void, onErr: (e: unknown) => void): T {
    if (!isThenable(value)) return value;
    try {
      return (value as any).then(
        (v: unknown) => {
          try {
            onOk(v);
          } catch {
            /* ignore */
          }
          return v;
        },
        (e: unknown) => {
          try {
            onErr(e);
          } catch {
            /* ignore */
          }
          throw e;
        },
      ) as T;
    } catch {
      return value;
    }
  }

  function observeForSdk(value: unknown, onOk: (v: unknown) => void, onErr: (e: unknown) => void): void {
    if (!isThenable(value)) return;
    try {
      (value as any).then(
        (v: unknown) => {
          try {
            onOk(v);
          } catch {
            /* ignore */
          }
        },
        (e: unknown) => {
          try {
            onErr(e);
          } catch {
            /* ignore */
          }
        },
      );
    } catch {
      /* ignore */
    }
  }

  // ------------------------------------------------------------------------------------------
  // DOM targets
  // ------------------------------------------------------------------------------------------

  const elementIds = new WeakMap<object, number>();
  let elementCounter = 0;

  function elementId(el: object): number {
    let id = elementIds.get(el);
    if (!id) {
      id = ++elementCounter;
      elementIds.set(el, id);
    }
    return id;
  }

  function describeTarget(target: unknown): TargetInfo {
    try {
      if (target === undefined || target === null) return { kind: "none", selector: "", exists: false };
      if (typeof target === "string") {
        let matches: NodeListOf<Element> | null = null;
        try {
          matches = doc.querySelectorAll(target);
        } catch {
          return { kind: "selector", selector: target, exists: false, matchCount: 0, hiddenReason: "invalid selector" };
        }
        if (!matches || matches.length === 0) return { kind: "selector", selector: target, exists: false, matchCount: 0 };
        return { ...measure(matches[0]), kind: "selector", selector: target, matchCount: matches.length };
      }
      if (Array.isArray(target) || (typeof (target as any).length === "number" && typeof (target as any).item === "function")) {
        const list = Array.from(target as ArrayLike<unknown>);
        const first = list.find((x) => x && (x as any).nodeType === 1) as Element | undefined;
        if (!first) return { kind: "elements", selector: `[${list.length} elements]`, exists: false, matchCount: 0 };
        return { ...measure(first), kind: "elements", matchCount: list.length };
      }
      if ((target as any).nodeType === 1) return { ...measure(target as Element), kind: "element" };
      // React refs and similar: { current: element }
      return { kind: "other", selector: Object.prototype.toString.call(target), exists: false };
    } catch {
      return { kind: "other", selector: "", exists: false };
    }
  }

  /** A short CSS-like path, e.g. `div#root > section > div:nth-of-type(2)`. */
  function elementPath(el: Element): string {
    const parts: string[] = [];
    let node: Element | null = el;
    while (node && parts.length < 4) {
      let part = describeElement(node);
      const parent: Element | null = node.parentElement;
      if (!node.id && parent) {
        const same = Array.from(parent.children).filter((c) => c.localName === node!.localName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      if (node.id || node.localName === "body") break;
      node = parent;
    }
    return parts.join(" > ");
  }

  function measure(el: Element): TargetInfo {
    const info: TargetInfo = {
      kind: "element",
      selector: el.id ? describeElement(el) : elementPath(el),
      exists: true,
      connected: el.isConnected,
      elementId: elementId(el),
    };
    if (!el.isConnected) {
      info.visible = false;
      info.hiddenReason = "element is not attached to the document";
      return info;
    }
    try {
      const rect = el.getBoundingClientRect();
      info.width = Math.round(rect.width);
      info.height = Math.round(rect.height);
      let reason: string | undefined;
      let node: Element | null = el;
      let depth = 0;
      while (node && depth++ < 30) {
        const style = win.getComputedStyle(node);
        if (style.display === "none") {
          reason = node === el ? "display: none" : `ancestor ${describeElement(node)} has display: none`;
          break;
        }
        if (style.visibility === "hidden" || style.visibility === "collapse") {
          if (node === el) reason = `visibility: ${style.visibility}`;
          break;
        }
        if (parseFloat(style.opacity) === 0) {
          reason = node === el ? "opacity: 0" : `ancestor ${describeElement(node)} has opacity: 0`;
          break;
        }
        node = node.parentElement;
      }
      // A container is normally empty (zero height) before render, so only zero width counts.
      if (!reason && rect.width === 0) reason = "container has zero width";
      info.visible = !reason;
      if (reason) info.hiddenReason = reason;
    } catch {
      /* ignore */
    }
    return info;
  }

  // ------------------------------------------------------------------------------------------
  // Callback tracking and network attribution
  // ------------------------------------------------------------------------------------------

  const syncStack: Invocation[] = [];
  const pending = new Map<number, Invocation>();
  const recent: RecentRequest[] = [];
  let requestCounter = 0;

  function currentAttribution(): { inv: Invocation; attribution: "sync" | "pending" } | null {
    if (syncStack.length) return { inv: syncStack[syncStack.length - 1], attribution: "sync" };
    if (pending.size) {
      let latest: Invocation | null = null;
      for (const inv of pending.values()) if (!latest || inv.startedAt >= latest.startedAt) latest = inv;
      if (latest) return { inv: latest, attribution: "pending" };
    }
    return null;
  }

  function wrapCallback<F extends Function>(
    detector: string,
    componentId: number,
    name: string,
    fn: F,
    options?: CallbackOptions,
  ): F {
    if (typeof fn !== "function") return fn;
    const original = unwrap(fn) as F;
    let perFn = callbackWrappers.get(original);
    if (!perFn) {
      perFn = new Map();
      callbackWrappers.set(original, perFn);
    }
    const cacheKey = `${componentId}:${name}`;
    const cached = perFn.get(cacheKey);
    if (cached) return cached as F;

    const wrapped = makeProxy(original, (call, thisArg, args) => {
      const inv: Invocation = { id: nextId(), componentId, name, detector, startedAt: perf.now() };
      let finished = false;
      const end = (outcome: "returned" | "resolved" | "threw" | "rejected", wasAsync: boolean, value: unknown) => {
        if (finished) return;
        finished = true;
        pending.delete(inv.id);
        const isError = outcome === "threw" || outcome === "rejected";
        emitFor(detector, {
          type: "callback-end",
          invocationId: inv.id,
          componentId,
          name,
          outcome,
          wasAsync,
          value: isError ? undefined : briefSerialize(value),
          error: isError ? serializeError(value) : undefined,
          durationMs: round(perf.now() - inv.startedAt),
        });
      };

      emitFor(detector, {
        type: "callback-start",
        invocationId: inv.id,
        componentId,
        name,
        args: args.map(briefSerialize),
      });
      try {
        options?.onArgs?.(args, inv.id);
      } catch {
        /* ignore */
      }

      syncStack.push(inv);
      let result: unknown;
      try {
        result = call(thisArg, args);
      } catch (err) {
        syncStack.pop();
        end("threw", false, err);
        throw err;
      }
      syncStack.pop();

      if (isThenable(result)) {
        pending.set(inv.id, inv);
        observeForSdk(
          result,
          (v) => end("resolved", true, v),
          (e) => end("rejected", true, e),
        );
      } else {
        end("returned", false, result);
      }
      return result;
    });
    perFn.set(cacheKey, wrapped);
    return wrapped;
  }

  /** For values the SDK produced (callback arguments, results): SDK-internal function bodies are noise. */
  function briefSerialize(value: unknown) {
    return serialize(value, { unwrap, maxFnSource: 160, maxDepth: 6 });
  }

  /**
   * Tracks a promise the merchant handed to the SDK (e.g. the order promise given to v6
   * `session.start()`), reporting it like a callback so its result, failure and requests show up.
   */
  function trackPromise(detector: string, componentId: number, name: string, promise: unknown): void {
    if (!isThenable(promise)) return;
    const inv: Invocation = { id: nextId(), componentId, name, detector, startedAt: perf.now() };
    emitFor(detector, { type: "callback-start", invocationId: inv.id, componentId, name, args: [] });
    pending.set(inv.id, inv);
    const end = (outcome: "resolved" | "rejected", value: unknown) => {
      pending.delete(inv.id);
      emitFor(detector, {
        type: "callback-end",
        invocationId: inv.id,
        componentId,
        name,
        outcome,
        wasAsync: true,
        value: outcome === "resolved" ? briefSerialize(value) : undefined,
        error: outcome === "rejected" ? serializeError(value) : undefined,
        durationMs: round(perf.now() - inv.startedAt),
      });
    };
    observeForSdk(
      promise,
      (v) => end("resolved", v),
      (e) => end("rejected", e),
    );
  }

  function safeSerialize(value: unknown) {
    return serialize(value, { unwrap });
  }

  function round(n: number): number {
    return Math.round(n * 10) / 10;
  }

  function trackRequest(api: "fetch" | "xhr", method: string, url: string): {
    req: RecentRequest;
    attributed: { inv: Invocation; attribution: "sync" | "pending" } | null;
  } {
    const req: RecentRequest = {
      requestId: ++requestCounter,
      api,
      method: method.toUpperCase(),
      url: absoluteUrl(url),
      startedAt: perf.now(),
      startPt: perf.now(),
      startT: Date.now(),
      stack: [],
    };
    const attributed = currentAttribution();
    // The call site is only worth capturing when the request will be reported or may be adopted.
    req.stack = captureStack().slice(0, 6);
    if (!attributed) {
      recent.push(req);
      if (recent.length > 30) recent.shift();
    }
    return { req, attributed };
  }

  function absoluteUrl(url: string): string {
    try {
      return new URL(url, doc.baseURI).href;
    } catch {
      return String(url);
    }
  }

  function emitRequestStart(
    req: RecentRequest,
    link: { detector: string; componentId: number; invocationId?: number; callback: string; attribution: "sync" | "pending" | "adopted" },
    requestBody?: string,
  ): void {
    emitFor(
      link.detector,
      {
        type: "network",
        requestId: req.requestId,
        phase: "start",
        api: req.api,
        method: req.method,
        url: req.url,
        invocationId: link.invocationId,
        componentId: link.componentId,
        callback: link.callback,
        attribution: link.attribution,
        requestBody,
        stack: req.stack,
      },
      { t: req.startT, pt: req.startPt },
    );
  }

  function emitRequestEnd(
    req: RecentRequest,
    link: { detector: string; componentId: number; invocationId?: number; callback: string; attribution: "sync" | "pending" | "adopted" },
    responseBody?: string,
  ): void {
    emitFor(link.detector, {
      type: "network",
      requestId: req.requestId,
      phase: "end",
      api: req.api,
      method: req.method,
      url: req.url,
      invocationId: link.invocationId,
      componentId: link.componentId,
      callback: link.callback,
      attribution: link.attribution,
      status: req.status,
      ok: req.ok,
      error: req.error,
      durationMs: round((req.endedAt ?? perf.now()) - req.startedAt),
      responseBody,
    });
  }

  function linkOf(req: RecentRequest, attributed: { inv: Invocation; attribution: "sync" | "pending" } | null) {
    if (attributed) {
      return {
        detector: attributed.inv.detector,
        componentId: attributed.inv.componentId,
        invocationId: attributed.inv.id,
        callback: attributed.inv.name,
        attribution: attributed.attribution,
      } as const;
    }
    if (req.adopted) {
      return {
        detector: req.adopted.detector,
        componentId: req.adopted.componentId,
        callback: req.adopted.label,
        attribution: "adopted",
      } as const;
    }
    return null;
  }

  function adoptRecentRequests(detector: string, componentId: number, label: string, withinMs: number): void {
    const now = perf.now();
    for (const req of recent) {
      if (req.adopted) continue;
      if (now - req.startedAt > withinMs) continue;
      req.adopted = { componentId, label, detector };
      const link = linkOf(req, null)!;
      emitRequestStart(req, link);
      if (req.endedAt !== undefined) emitRequestEnd(req, link);
    }
  }

  function bodyToString(body: unknown): string | undefined {
    try {
      if (typeof body === "string") return scrubBody(body, BODY_LIMIT);
      if (body && typeof (body as any).toString === "function" && Object.prototype.toString.call(body) === "[object URLSearchParams]") {
        return scrubBody(String(body), BODY_LIMIT);
      }
      if (body !== undefined && body !== null) return `[${Object.prototype.toString.call(body).slice(8, -1)}]`;
    } catch {
      /* ignore */
    }
    return undefined;
  }

  function isTextual(contentType: string | null): boolean {
    return !!contentType && /json|text|x-www-form-urlencoded|xml/i.test(contentType);
  }

  function installNetworkHooks(): void {
    // fetch -------------------------------------------------------------------------------
    const nativeFetch = win.fetch;
    if (typeof nativeFetch === "function") {
      const fetchProxy = makeProxy(nativeFetch, (call, thisArg, args) => {
        let tracked: ReturnType<typeof trackRequest> | null = null;
        let requestBody: string | undefined;
        try {
          const input = args[0] as any;
          const init = (args[1] || {}) as any;
          const isRequest = input && typeof input === "object" && typeof input.url === "string";
          const url = isRequest ? input.url : String(input);
          const method = init.method || (isRequest ? input.method : "GET") || "GET";
          tracked = trackRequest("fetch", method, url);
          if (tracked.attributed && settings.captureBodies) requestBody = bodyToString(init.body);
          const link = linkOf(tracked.req, tracked.attributed);
          if (link) emitRequestStart(tracked.req, link, requestBody);
        } catch {
          tracked = null;
        }

        const result = call(thisArg, args);
        if (!tracked) return result;
        const { req, attributed } = tracked;

        // A cross-origin (third-party) script called fetch: its rejections are muted by the browser.
        return observeReturned(
          result,
          isCrossOrigin(req.stack[0]?.url),
          (res: any) => {
            req.endedAt = perf.now();
            req.status = res?.status;
            req.ok = res?.ok;
            const link = linkOf(req, attributed);
            if (!link) return;
            if (attributed && settings.captureBodies && res && isTextual(res.headers?.get?.("content-type"))) {
              // Reading a clone leaves the merchant's response untouched.
              res
                .clone()
                .text()
                .then(
                  (text: string) => emitRequestEnd(req, link, scrubBody(text, BODY_LIMIT)),
                  () => emitRequestEnd(req, link),
                );
            } else {
              emitRequestEnd(req, link);
            }
          },
          (err) => {
            req.endedAt = perf.now();
            req.error = serializeError(err).message;
            const link = linkOf(req, attributed);
            if (link) emitRequestEnd(req, link);
          },
        );
      });
      try {
        win.fetch = fetchProxy;
      } catch {
        /* ignore */
      }
    }

    // XMLHttpRequest ----------------------------------------------------------------------
    const XHR = win.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      const meta = new WeakMap<object, { method: string; url: string }>();
      const proto = XHR.prototype;
      const nativeOpen = proto.open;
      const nativeSend = proto.send;
      const nativeAddEventListener = proto.addEventListener;

      proto.open = makeProxy(nativeOpen, (call, thisArg, args) => {
        try {
          meta.set(thisArg as object, { method: String(args[0] ?? "GET"), url: String(args[1] ?? "") });
        } catch {
          /* ignore */
        }
        return call(thisArg, args);
      });

      proto.send = makeProxy(nativeSend, (call, thisArg, args) => {
        try {
          const xhr = thisArg as XMLHttpRequest;
          const info = meta.get(xhr);
          if (info) {
            const { req, attributed } = trackRequest("xhr", info.method, info.url);
            const link = linkOf(req, attributed);
            if (link) {
              emitRequestStart(req, link, attributed && settings.captureBodies ? bodyToString(args[0]) : undefined);
            }
            nativeAddEventListener.call(xhr, "loadend", () => {
              try {
                req.endedAt = perf.now();
                req.status = xhr.status;
                req.ok = xhr.status >= 200 && xhr.status < 300;
                if (xhr.status === 0) req.error = "request failed or was aborted";
                const finalLink = linkOf(req, attributed);
                if (!finalLink) return;
                let body: string | undefined;
                if (
                  attributed &&
                  settings.captureBodies &&
                  (xhr.responseType === "" || xhr.responseType === "text") &&
                  isTextual(xhr.getResponseHeader("content-type"))
                ) {
                  body = scrubBody(xhr.responseText, BODY_LIMIT);
                }
                emitRequestEnd(req, finalLink, body);
              } catch {
                /* ignore */
              }
            });
          }
        } catch {
          /* ignore */
        }
        return call(thisArg, args);
      });
    }
  }

  // ------------------------------------------------------------------------------------------
  // Global traps
  // ------------------------------------------------------------------------------------------

  const trapGetters = new WeakSet<Function>();

  function trapGlobal(name: string, onValue: (value: unknown) => void): void {
    try {
      const existing = Object.getOwnPropertyDescriptor(win, name);
      if (existing && existing.get && trapGetters.has(existing.get)) return;
      const report = (value: unknown) => {
        if (value !== null && (typeof value === "object" || typeof value === "function")) {
          try {
            onValue(value);
          } catch {
            /* ignore */
          }
        }
      };
      if (existing && (!existing.configurable || existing.get || existing.set)) {
        // Someone else's accessor, or locked: leave it alone and just look at the current value.
        if ("value" in existing) report(existing.value);
        return;
      }
      let current: unknown = existing ? existing.value : undefined;
      report(current);
      const getter = function () {
        report(current);
        return current;
      };
      trapGetters.add(getter);
      Object.defineProperty(win, name, {
        configurable: true,
        enumerable: true,
        get: getter,
        set(value: unknown) {
          current = value;
          report(value);
        },
      });
    } catch {
      /* ignore */
    }
  }

  // ------------------------------------------------------------------------------------------
  // Detector contexts
  // ------------------------------------------------------------------------------------------

  function makeContext(detectorId: string, vendorPatterns: RegExp[], state: { vendorMuted: boolean }): HookContext {
    const ctx: HookContext = {
      detectorId,
      emit: (event) => emitFor(detectorId, event),
      nextId,
      serialize: safeSerialize,
      serializeError,
      captureStack,
      describeTarget,
      wrapFunction,
      isWrapped,
      wrapMethod,
      wrapCallback: (componentId, name, fn, options) => wrapCallback(detectorId, componentId, name, fn, options),
      recordMethod(componentId, method, args, invoke, extra) {
        const stack = captureStack();
        // The SDK calling its own methods (e.g. render() checking isEligible()) is not the
        // merchant's doing, so it is not recorded.
        if (stack.length && vendorPatterns.some((re) => re.test(stack[0].url))) return invoke();
        const callId = nextId();
        const started = perf.now();
        emitFor(detectorId, {
          type: "component-method",
          callId,
          componentId,
          method,
          args: extra?.serializeArgs === false ? [] : args.map(safeSerialize),
          target: extra?.target,
          stack,
        });
        const done = (outcome: "returned" | "resolved" | "threw" | "rejected", value: unknown) => {
          const isError = outcome === "threw" || outcome === "rejected";
          emitFor(detectorId, {
            type: "component-method-result",
            callId,
            componentId,
            method,
            outcome,
            value: isError ? undefined : briefSerialize(extra?.mapResult ? extra.mapResult(value) : value),
            error: isError ? serializeError(value) : undefined,
            durationMs: round(perf.now() - started),
          });
        };
        let result: unknown;
        try {
          result = invoke();
        } catch (err) {
          done("threw", err);
          throw err;
        }
        if (isThenable(result)) {
          return observeReturned(
            result,
            state.vendorMuted,
            (v) => {
              try {
                extra?.onResult?.(v);
              } catch {
                /* ignore */
              }
              done("resolved", v);
            },
            (e) => done("rejected", e),
          );
        }
        try {
          extra?.onResult?.(result);
        } catch {
          /* ignore */
        }
        done("returned", result);
        return result;
      },
      observeForCaller: (value, onOk, onErr) => observeReturned(value, state.vendorMuted, onOk, onErr),
      observeForSdk,
      trapGlobal,
      adoptRecentRequests: (componentId, label, withinMs) =>
        adoptRecentRequests(detectorId, componentId, label, withinMs),
      isThenable,
      trackPromise: (componentId, name, promise) => trackPromise(detectorId, componentId, name, promise),
    };
    return ctx;
  }

  const detectors = hooksList.map((hooks) => {
    // Whether promises made by the SDK's script have muted errors: true for a cross-origin script
    // loaded without the `crossorigin` attribute, which is how SDKs are normally included.
    const state = { vendorMuted: true };
    return { hooks, state, ctx: makeContext(hooks.id, hooks.vendorUrlPatterns ?? hooks.scriptUrlPatterns, state) };
  });

  // ------------------------------------------------------------------------------------------
  // Script observation
  // ------------------------------------------------------------------------------------------

  const knownScripts = new WeakMap<Element, ObservedScript & { startedAt: number; done: boolean; detector: number }>();
  let scriptCounter = 0;
  let parsing = doc.readyState === "loading";

  /**
   * Who gave an SDK script its address. `script.src = …` is where a loader names the file it wants,
   * and unlike the insertion itself (seen later, by a MutationObserver) it can be observed as it
   * happens, with the page's call stack. Only addresses that belong to a detector are looked at.
   */
  const srcSetStacks = new WeakMap<object, Frame[]>();

  function watchScriptSrc(): void {
    try {
      const proto = (win as any).HTMLScriptElement?.prototype;
      const own = proto && Object.getOwnPropertyDescriptor(proto, "src");
      if (!own || typeof own.set !== "function" || !own.configurable) return;
      const TrustedUrl = (win as any).TrustedScriptURL;
      const set = makeProxy(own.set, (call, thisArg, args) => {
        try {
          const value = args[0];
          // Never stringify an arbitrary object: its toString() would be the page's code.
          const url = typeof value === "string" ? value : TrustedUrl && value instanceof TrustedUrl ? String(value) : "";
          if (url && thisArg && typeof thisArg === "object" && detectors.some((d) => d.hooks.scriptUrlPatterns.some((re) => re.test(url)))) {
            srcSetStacks.set(thisArg, captureStack());
          }
        } catch {
          /* ignore */
        }
        return call(thisArg, args);
      });
      Object.defineProperty(proto, "src", { ...own, set });
    } catch {
      /* ignore */
    }
  }

  /** The address the document was loaded from: a later difference means a route change without a reload. */
  const initialPath = (() => {
    try {
      return win.location.pathname + win.location.search;
    } catch {
      return "";
    }
  })();

  /**
   * Whether the visitor has clicked, tapped or typed in this document. Chrome's own record
   * (navigator.userActivation) can carry over from the previous page of the same site, so it would
   * read true on arrival; listening here cannot.
   */
  let interacted = false;
  try {
    const onInteraction = (e: Event): void => {
      if (e.isTrusted) interacted = true;
    };
    for (const type of ["pointerdown", "keydown"]) win.addEventListener(type, onInteraction, { capture: true, passive: true });
  } catch {
    /* ignore */
  }

  /** What was true of the page at the moment a script was added by code. */
  function insertionContext(el: Element): { stack?: Frame[]; softNavigation?: boolean; afterInteraction?: boolean } {
    const out: { stack?: Frame[]; softNavigation?: boolean; afterInteraction?: boolean } = {};
    try {
      const stack = srcSetStacks.get(el);
      if (stack?.length) out.stack = stack;
      out.softNavigation = win.location.pathname + win.location.search !== initialPath;
      out.afterInteraction = interacted;
    } catch {
      /* ignore */
    }
    return out;
  }

  function attrsOf(el: Element): Record<string, string> {
    const out: Record<string, string> = {};
    for (const attr of Array.from(el.attributes)) {
      if (attr.name === "src") continue;
      out[attr.name] = attr.value;
    }
    return out;
  }

  function considerScript(el: Element, how: "parser" | "dynamic" | "existing"): void {
    try {
      if (el.localName !== "script" || knownScripts.has(el)) return;
      const script = el as HTMLScriptElement;
      const src = script.src;
      if (!src) return;
      for (let i = 0; i < detectors.length; i++) {
        const { hooks, ctx, state } = detectors[i];
        if (!hooks.scriptUrlPatterns.some((re) => re.test(src))) continue;
        state.vendorMuted = isCrossOrigin(src) && !script.hasAttribute("crossorigin");
        const observed = {
          scriptId: ++scriptCounter,
          element: script,
          src,
          attrs: attrsOf(script),
          startedAt: perf.now(),
          done: false,
          detector: i,
        };
        knownScripts.set(el, observed);
        ctx.emit({
          type: "sdk-script",
          scriptId: observed.scriptId,
          src,
          attrs: observed.attrs,
          insertedBy: how,
          async: script.async,
          defer: script.defer,
          inHead: !!script.closest?.("head"),
          ...(how === "dynamic" ? insertionContext(el) : {}),
        });
        try {
          hooks.onScript?.(ctx, observed);
        } catch {
          /* ignore */
        }
        return;
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * Scripts made with document.createElement default to `async = true`; parser-inserted ones only
   * report async when the attribute is present.
   */
  function looksParserInserted(el: HTMLScriptElement): boolean {
    return !el.async || el.hasAttribute("async");
  }

  function onScriptSettled(e: Event, ok: boolean): void {
    try {
      const el = e.target as Element | null;
      if (!el || el.localName !== "script") return;
      if (!knownScripts.has(el)) considerScript(el, "dynamic");
      const observed = knownScripts.get(el);
      if (!observed || observed.done) return;
      observed.done = true;
      const { hooks, ctx } = detectors[observed.detector];
      // Run the hook first: this fires before the page's own onload handlers.
      try {
        hooks.onScriptLoad?.(ctx, observed, ok);
      } catch {
        /* ignore */
      }
      // The browser's own record of the download (read-only).
      let fetchStartPt: number | undefined;
      let responseEndPt: number | undefined;
      try {
        const entries = perf.getEntriesByName(observed.src, "resource") as PerformanceResourceTiming[];
        const entry = entries[entries.length - 1];
        if (entry) {
          fetchStartPt = round(entry.startTime);
          if (entry.responseEnd > 0) responseEndPt = round(entry.responseEnd);
        }
      } catch {
        /* ignore */
      }
      ctx.emit({
        type: "sdk-script-loaded",
        scriptId: observed.scriptId,
        ok,
        durationMs: round(perf.now() - observed.startedAt),
        fetchStartPt,
        responseEndPt,
      });
    } catch {
      /* ignore */
    }
  }

  // ------------------------------------------------------------------------------------------
  // Page load milestones
  // ------------------------------------------------------------------------------------------

  /**
   * Reports when the top-level page reached each point of its own load, read from the browser's
   * performance records. They are what "the SDK was requested late" is measured against.
   */
  function watchPageTiming(): () => void {
    const detector = hooksList[0]?.id;
    if (!isTop || !detector) return () => {};
    const reported = new Set<PageMilestone>();
    let repeats = 0;
    const report = (milestone: PageMilestone, pt: number): void => {
      try {
        if (!(pt > 0)) return;
        if (reported.has(milestone)) {
          // The largest paint is revised as bigger elements appear; the rest happen once.
          if (milestone !== "largest-contentful-paint" || ++repeats > 10) return;
        }
        reported.add(milestone);
        emitFor(detector, { type: "page-timing", milestone }, { t: Date.now() - (perf.now() - pt), pt });
      } catch {
        /* ignore */
      }
    };
    const readNavigation = (): void => {
      try {
        const nav = perf.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
        if (!nav) return;
        report("response-start", nav.responseStart);
        report("dom-content-loaded", nav.domContentLoadedEventStart);
        report("load", nav.loadEventStart);
      } catch {
        /* ignore */
      }
    };
    const observe = (type: string, onEntry: (entry: PerformanceEntry) => void): void => {
      try {
        const Observer = (win as any).PerformanceObserver;
        if (typeof Observer !== "function") return;
        new Observer((list: PerformanceObserverEntryList) => {
          for (const entry of list.getEntries()) onEntry(entry);
        }).observe({ type, buffered: true });
      } catch {
        /* this browser does not record the type */
      }
    };
    observe("paint", (entry) => {
      if (entry.name === "first-contentful-paint") report("first-contentful-paint", entry.startTime);
    });
    observe("largest-contentful-paint", (entry) => report("largest-contentful-paint", entry.startTime));
    readNavigation();
    return readNavigation;
  }

  function scanExisting(how: "parser" | "existing"): void {
    try {
      for (const el of Array.from(doc.scripts)) considerScript(el, how);
    } catch {
      /* ignore */
    }
  }

  function rescanAll(): void {
    scanExisting("parser");
    for (const { hooks, ctx } of detectors) {
      try {
        hooks.rescan?.(ctx);
      } catch {
        /* ignore */
      }
    }
  }

  // ------------------------------------------------------------------------------------------
  // Start
  // ------------------------------------------------------------------------------------------

  try {
    installNetworkHooks();
  } catch {
    /* ignore */
  }

  for (const { hooks, ctx } of detectors) {
    try {
      hooks.install(ctx);
    } catch {
      /* ignore */
    }
  }

  watchScriptSrc();
  const readPageTiming = watchPageTiming();

  scanExisting(parsing ? "parser" : "existing");

  try {
    const observer = new win.MutationObserver((records) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (node.nodeType !== 1) continue;
          const el = node as Element;
          if (el.localName === "script") {
            considerScript(el, parsing && looksParserInserted(el as HTMLScriptElement) ? "parser" : "dynamic");
          } else if (el.firstElementChild && el.querySelectorAll) {
            for (const s of Array.from(el.querySelectorAll("script[src]"))) considerScript(s, parsing ? "parser" : "dynamic");
          }
        }
      }
    });
    observer.observe(doc, { childList: true, subtree: true });
  } catch {
    /* ignore */
  }

  // `load` does not bubble, but it can be captured on the document. Capturing means the SDK's
  // global is instrumented before any of the page's own onload handlers run.
  doc.addEventListener("load", (e) => onScriptSettled(e, true), true);
  doc.addEventListener("error", (e) => onScriptSettled(e, false), true);

  doc.addEventListener("DOMContentLoaded", () => {
    parsing = false;
    rescanAll();
    readPageTiming();
  });
  win.addEventListener("load", () => {
    parsing = false;
    rescanAll();
    readPageTiming();
    // The load event's own start time is only on record once its handlers have run.
    nativeSetTimeout(readPageTiming, 0);
    nativeSetTimeout(rescanAll, 1500);
    nativeSetTimeout(rescanAll, 5000);
  });
}
