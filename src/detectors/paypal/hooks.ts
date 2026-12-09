import type { Generation } from "../../shared/events";
import { detectFrameworks } from "../../shared/frameworks";
import type { DetectorHooks, HookContext, ObservedScript } from "../types";
import { SDK_SCRIPT_PATTERNS, isV6ScriptUrl } from "./sdk-url";

/**
 * PayPal instrumentation for the page's MAIN world.
 *
 * v5: `window[namespace]` is a plain object whose entry points (`Buttons`, `CardFields`, ...) are
 * assigned one by one, and the whole namespace is deleted and re-created if the SDK loads again.
 * v6: `window[namespace]` is `{ createInstance, version }` (or lives at `window.paypal.v6` when v5
 * is also present). `createInstance()` resolves to an instance whose `create*` methods are session
 * factories; sessions are started with `session.start(options, orderPromise)`.
 */

const V5_FACTORIES = ["Buttons", "Marks", "Messages", "CardFields", "PaymentFields", "Googlepay", "Applepay"];
const V5_API_FUNCTIONS = ["getFundingSources", "isFundingEligible", "rememberFunding"];
const V5_INSTANCE_METHODS = ["render", "isEligible", "close", "updateProps", "submit", "getState", "resume", "hasReturned"];
const V5_CARD_FIELD_FACTORIES = ["NameField", "NumberField", "CVVField", "ExpiryField"];
const ACTION_GROUPS = ["order", "subscription", "payment"];
/** Config keys that hold a bag of callbacks one level down. */
const NESTED_CALLBACK_KEYS = ["inputEvents"];

const WEB_COMPONENT_TAGS = [
  "paypal-button",
  "venmo-button",
  "paypal-pay-later-button",
  "paypal-credit-button",
  "paypal-basic-card-button",
  "paypal-message",
  "paypal-mark",
  "venmo-mark",
  "apple-pay-button",
];

type Call = (thisArg: unknown, args: unknown[]) => unknown;

export function createPayPalHooks(win: Window & typeof globalThis = window): DetectorHooks {
  const namespaces = new Set<string>(["paypal"]);
  const globalSignatures = new WeakMap<object, string>();
  const dirtyGlobals = new Map<object, string>();
  const reportedElements = new WeakSet<Element>();
  const reportedEvidence = new Set<string>();
  const actionContext = new WeakMap<object, { componentId: number; callback: string; invocationId: number }>();
  let sawSdk = false;

  function isObjectLike(v: unknown): v is Record<string, any> {
    return v !== null && (typeof v === "object" || typeof v === "function");
  }

  function functionKeys(obj: unknown): string[] {
    const keys = new Set<string>();
    try {
      let cur: any = obj;
      let depth = 0;
      while (cur && cur !== Object.prototype && cur !== Function.prototype && depth++ < 4) {
        for (const key of Object.getOwnPropertyNames(cur)) {
          if (key === "constructor" || key.startsWith("_")) continue;
          const d = Object.getOwnPropertyDescriptor(cur, key);
          if (d && typeof d.value === "function") keys.add(key);
        }
        cur = Object.getPrototypeOf(cur);
      }
    } catch {
      /* ignore */
    }
    return Array.from(keys);
  }

  const summarize = (value: unknown): unknown =>
    isObjectLike(value) && !Array.isArray(value) && functionKeys(value).length > 0
      ? { $t: "sdk-object", methods: functionKeys(value) }
      : value;

  // ----------------------------------------------------------------------------------------
  // Config and callbacks
  // ----------------------------------------------------------------------------------------

  /**
   * Returns a shallow copy of the merchant's config with its callbacks wrapped. The merchant's own
   * object is never modified. Returns the same object when there is nothing to wrap.
   */
  function wrapConfig(ctx: HookContext, componentId: number, cfg: unknown): unknown {
    if (!isObjectLike(cfg) || Array.isArray(cfg) || typeof cfg === "function") return cfg;
    let copy: Record<string, any> | null = null;
    const ensureCopy = () => {
      if (!copy) {
        copy = Object.create(Object.getPrototypeOf(cfg));
        Object.defineProperties(copy, Object.getOwnPropertyDescriptors(cfg));
      }
      return copy!;
    };
    for (const key of Object.keys(cfg)) {
      const d = Object.getOwnPropertyDescriptor(cfg, key);
      if (!d || !("value" in d)) continue;
      const value = d.value;
      if (typeof value === "function") {
        const wrapped = ctx.wrapCallback(componentId, key, value, {
          onArgs: (args, invocationId) => instrumentActions(ctx, args[1], componentId, key, invocationId),
        });
        Object.defineProperty(ensureCopy(), key, { ...d, value: wrapped });
      } else if (NESTED_CALLBACK_KEYS.includes(key) && isObjectLike(value)) {
        const inner: Record<string, any> = { ...value };
        let changed = false;
        for (const innerKey of Object.keys(inner)) {
          if (typeof inner[innerKey] === "function") {
            inner[innerKey] = ctx.wrapCallback(componentId, `${key}.${innerKey}`, inner[innerKey]);
            changed = true;
          }
        }
        if (changed) Object.defineProperty(ensureCopy(), key, { ...d, value: inner });
      }
    }
    return copy ?? cfg;
  }

  /** Records calls the merchant makes on `actions` (e.g. `actions.order.create(...)`). */
  function instrumentActions(
    ctx: HookContext,
    actions: unknown,
    componentId: number,
    callback: string,
    invocationId: number,
  ): void {
    if (!isObjectLike(actions) || typeof actions === "function") return;
    const wrapAll = (obj: Record<string, any>, prefix: string) => {
      actionContext.set(obj, { componentId, callback, invocationId });
      for (const key of Object.keys(obj)) {
        if (typeof obj[key] !== "function" || ctx.isWrapped(obj[key])) continue;
        ctx.wrapMethod(obj, key, (call, thisArg, args) => {
          const current = actionContext.get(obj);
          if (current) {
            ctx.emit({
              type: "action-call",
              invocationId: current.invocationId,
              componentId: current.componentId,
              callback: current.callback,
              path: prefix + key,
              args: args.map((a) => ctx.serialize(a)),
            });
          }
          return call(thisArg, args);
        });
      }
    };
    wrapAll(actions, "");
    for (const group of ACTION_GROUPS) {
      const sub = actions[group];
      if (isObjectLike(sub) && typeof sub !== "function") wrapAll(sub, group + ".");
    }
  }

  // ----------------------------------------------------------------------------------------
  // v5
  // ----------------------------------------------------------------------------------------

  function v5Factory(ctx: HookContext, namespace: string, api: string) {
    return (call: Call, thisArg: unknown, args: unknown[]) => {
      const componentId = ctx.nextId();
      const cfg = args[0];
      let passArgs = args;
      try {
        const wrapped = wrapConfig(ctx, componentId, cfg);
        if (wrapped !== cfg) passArgs = [wrapped, ...args.slice(1)];
      } catch {
        passArgs = args;
      }
      ctx.emit({
        type: "component-create",
        componentId,
        api,
        generation: "v5",
        namespace,
        config: ctx.serialize(cfg),
        stack: ctx.captureStack(),
      });
      let instance: unknown;
      try {
        instance = call(thisArg, passArgs);
      } catch (err) {
        reportCreateError(ctx, componentId, err);
        throw err;
      }
      try {
        instrumentV5Instance(ctx, instance, componentId);
      } catch {
        /* ignore */
      }
      return instance;
    };
  }

  function reportCreateError(ctx: HookContext, componentId: number, err: unknown): void {
    ctx.emit({
      type: "component-method-result",
      callId: 0,
      componentId,
      method: "(create)",
      outcome: "threw",
      error: ctx.serializeError(err),
      durationMs: 0,
    });
  }

  function instrumentV5Instance(ctx: HookContext, instance: unknown, componentId: number): void {
    if (!isObjectLike(instance)) return;
    for (const method of V5_INSTANCE_METHODS) {
      if (typeof instance[method] !== "function") continue;
      ctx.wrapMethod(instance, method, (call, thisArg, args) => {
        let callArgs = args;
        if (method === "updateProps") {
          try {
            const wrapped = wrapConfig(ctx, componentId, args[0]);
            if (wrapped !== args[0]) callArgs = [wrapped, ...args.slice(1)];
          } catch {
            callArgs = args;
          }
        }
        return ctx.recordMethod(componentId, method, args, () => call(thisArg, callArgs), {
          target: method === "render" ? ctx.describeTarget(args[0]) : undefined,
          // submit() can carry cardholder name and billing address.
          serializeArgs: method !== "submit",
          mapResult: summarize,
          // Once buttons are on the page, the hosts of PayPal's iframes show which environment
          // the client ID belongs to.
          onResult: method === "render" ? () => void win.setTimeout(() => scanEnvironment(ctx), 1500) : undefined,
        });
      });
    }
    for (const factory of V5_CARD_FIELD_FACTORIES) {
      if (typeof instance[factory] !== "function") continue;
      ctx.wrapMethod(instance, factory, (call, thisArg, args) =>
        ctx.recordMethod(componentId, factory, args, () => call(thisArg, args), {
          mapResult: summarize,
          onResult: (field) => {
            if (!isObjectLike(field) || typeof field.render !== "function") return;
            ctx.wrapMethod(field, "render", (fieldCall, fieldThis, fieldArgs) =>
              ctx.recordMethod(componentId, `${factory}.render`, fieldArgs, () => fieldCall(fieldThis, fieldArgs), {
                target: ctx.describeTarget(fieldArgs[0]),
                mapResult: summarize,
              }),
            );
          },
        }),
      );
    }
  }

  function instrumentHostedFields(ctx: HookContext, namespace: string, hostedFields: Record<string, any>): void {
    if (typeof hostedFields.render === "function" && !ctx.isWrapped(hostedFields.render)) {
      ctx.wrapMethod(hostedFields, "render", (call, thisArg, args) => {
        const componentId = ctx.nextId();
        const cfg = args[0];
        let passArgs = args;
        try {
          const wrapped = wrapConfig(ctx, componentId, cfg);
          if (wrapped !== cfg) passArgs = [wrapped, ...args.slice(1)];
        } catch {
          passArgs = args;
        }
        ctx.emit({
          type: "component-create",
          componentId,
          api: "HostedFields",
          generation: "v5",
          namespace,
          config: ctx.serialize(cfg),
          stack: ctx.captureStack(),
        });
        return ctx.recordMethod(componentId, "render", [], () => call(thisArg, passArgs), {
          mapResult: summarize,
          onResult: (handler) => {
            if (!isObjectLike(handler)) return;
            for (const method of ["submit", "teardown"]) {
              if (typeof handler[method] !== "function") continue;
              ctx.wrapMethod(handler, method, (c, t, a) =>
                ctx.recordMethod(componentId, method, [], () => c(t, a), { mapResult: summarize }),
              );
            }
          },
        });
      });
    }
    if (typeof hostedFields.isEligible === "function" && !ctx.isWrapped(hostedFields.isEligible)) {
      ctx.wrapMethod(hostedFields, "isEligible", (call, thisArg, args) =>
        recordApiCall(ctx, namespace, "HostedFields.isEligible", args, () => call(thisArg, args)),
      );
    }
  }

  function recordApiCall(ctx: HookContext, namespace: string, name: string, args: unknown[], invoke: () => unknown) {
    const stack = ctx.captureStack();
    let result: unknown;
    try {
      result = invoke();
    } catch (err) {
      ctx.emit({ type: "api-call", namespace, name, args: args.map((a) => ctx.serialize(a)), error: ctx.serializeError(err), stack });
      throw err;
    }
    ctx.emit({
      type: "api-call",
      namespace,
      name,
      args: args.map((a) => ctx.serialize(a)),
      result: ctx.serialize(summarize(result)),
      stack,
    });
    return result;
  }

  // ----------------------------------------------------------------------------------------
  // v6
  // ----------------------------------------------------------------------------------------

  function v6CreateInstance(ctx: HookContext, namespace: string) {
    return (call: Call, thisArg: unknown, args: unknown[]) => {
      const componentId = ctx.nextId();
      const options = args[0];
      ctx.emit({
        type: "component-create",
        componentId,
        api: "createInstance",
        generation: "v6",
        namespace,
        config: ctx.serialize(options),
        stack: ctx.captureStack(),
      });
      // A client token is usually fetched from the merchant's server right before this call.
      if (isObjectLike(options) && options.clientToken) {
        ctx.adoptRecentRequests(componentId, "before createInstance (client token)", 5000);
      }
      return ctx.recordMethod(componentId, "createInstance", [], () => call(thisArg, args), {
        mapResult: summarize,
        onResult: (instance) => instrumentV6Instance(ctx, instance, componentId, namespace),
      });
    };
  }

  function instrumentV6Instance(ctx: HookContext, instance: unknown, instanceId: number, namespace: string): void {
    if (!isObjectLike(instance)) return;
    for (const key of functionKeys(instance)) {
      if (/^create/.test(key)) {
        ctx.wrapMethod(instance, key, v6Factory(ctx, namespace, key, instanceId));
      } else if (key === "findEligibleMethods" || key === "hydrateEligibleMethods") {
        ctx.wrapMethod(instance, key, (call, thisArg, args) =>
          ctx.recordMethod(instanceId, key, args, () => call(thisArg, args), {
            mapResult: summarize,
            onResult: (eligibility) => {
              if (!isObjectLike(eligibility)) return;
              for (const method of ["isEligible", "getDetails"]) {
                if (typeof eligibility[method] !== "function") continue;
                ctx.wrapMethod(eligibility, method, (c, t, a) =>
                  ctx.recordMethod(instanceId, `eligibility.${method}`, a, () => c(t, a)),
                );
              }
            },
          }),
        );
      } else {
        ctx.wrapMethod(instance, key, (call, thisArg, args) =>
          ctx.recordMethod(instanceId, key, args, () => call(thisArg, args), { mapResult: summarize }),
        );
      }
    }
  }

  function v6Factory(ctx: HookContext, namespace: string, api: string, parentId: number) {
    return (call: Call, thisArg: unknown, args: unknown[]) => {
      const componentId = ctx.nextId();
      const cfg = args[0];
      let passArgs = args;
      try {
        const wrapped = wrapConfig(ctx, componentId, cfg);
        if (wrapped !== cfg) passArgs = [wrapped, ...args.slice(1)];
      } catch {
        passArgs = args;
      }
      ctx.emit({
        type: "component-create",
        componentId,
        parentId,
        api,
        generation: "v6",
        namespace,
        config: ctx.serialize(cfg),
        stack: ctx.captureStack(),
      });
      let result: unknown;
      try {
        result = call(thisArg, passArgs);
      } catch (err) {
        reportCreateError(ctx, componentId, err);
        throw err;
      }
      const setup = (session: unknown) => {
        try {
          instrumentV6Session(ctx, session, componentId);
        } catch {
          /* ignore */
        }
      };
      if (ctx.isThenable(result)) {
        return ctx.observeForCaller(result, setup, (err) => reportCreateError(ctx, componentId, err));
      }
      setup(result);
      return result;
    };
  }

  function instrumentV6Session(ctx: HookContext, session: unknown, componentId: number): void {
    if (!isObjectLike(session)) return;
    for (const key of functionKeys(session)) {
      if (key === "start") {
        ctx.wrapMethod(session, key, (call, thisArg, args) => {
          // The order promise is created by the merchant just before start() is called, so the
          // request behind it has already begun.
          ctx.adoptRecentRequests(componentId, "start() order promise", 500);
          ctx.trackPromise(componentId, "start() order promise", args[1]);
          return ctx.recordMethod(componentId, "start", [args[0]], () => call(thisArg, args), { mapResult: summarize });
        });
      } else if (key === "on") {
        ctx.wrapMethod(session, key, (call, thisArg, args) => {
          let callArgs = args;
          if (typeof args[1] === "function") {
            callArgs = [args[0], ctx.wrapCallback(componentId, `on(${String(args[0])})`, args[1] as Function), ...args.slice(2)];
          }
          return ctx.recordMethod(componentId, key, args, () => call(thisArg, callArgs), { mapResult: summarize });
        });
      } else {
        ctx.wrapMethod(session, key, (call, thisArg, args) =>
          ctx.recordMethod(componentId, key, args, () => call(thisArg, args), {
            // Card field submit() carries cardholder details.
            serializeArgs: key !== "submit",
            mapResult: summarize,
            onResult: (child) => {
              // e.g. createCardFieldsComponent() / createLearnMore(): leave their internals alone.
              void child;
            },
          }),
        );
      }
    }
  }

  // ----------------------------------------------------------------------------------------
  // Namespace handling
  // ----------------------------------------------------------------------------------------

  function generationOf(ns: Record<string, any>): Generation {
    try {
      const version = typeof ns.version === "string" ? ns.version : "";
      if (version.startsWith("6")) return "v6";
      if (version.startsWith("5")) return "v5";
      if (typeof ns.createInstance === "function" && typeof ns.Buttons !== "function") return "v6";
      if (typeof ns.Buttons === "function" || typeof ns.Messages === "function") return "v5";
    } catch {
      /* ignore */
    }
    return "unknown";
  }

  function instrumentNamespace(ctx: HookContext, name: string, ns: unknown): void {
    if (!isObjectLike(ns)) return;
    try {
      for (const api of V5_FACTORIES) {
        const fn = ns[api];
        if (typeof fn === "function" && !ctx.isWrapped(fn)) ctx.wrapMethod(ns, api, v5Factory(ctx, name, api));
      }
      for (const api of V5_API_FUNCTIONS) {
        const fn = ns[api];
        if (typeof fn === "function" && !ctx.isWrapped(fn)) {
          ctx.wrapMethod(ns, api, (call, thisArg, args) => recordApiCall(ctx, name, api, args, () => call(thisArg, args)));
        }
      }
      if (isObjectLike(ns.HostedFields)) instrumentHostedFields(ctx, name, ns.HostedFields);
      if (typeof ns.createInstance === "function" && !ctx.isWrapped(ns.createInstance)) {
        ctx.wrapMethod(ns, "createInstance", v6CreateInstance(ctx, name));
      }
      // v6 loaded next to v5 lives at paypal.v6.
      if (isObjectLike(ns.v6) && typeof ns.v6.createInstance === "function") {
        instrumentNamespace(ctx, `${name}.v6`, ns.v6);
      }
      noteGlobal(ctx, name, ns);
    } catch {
      /* ignore */
    }
  }

  /** Reports the namespace once it stops changing (the SDK assigns its exports one at a time). */
  function noteGlobal(ctx: HookContext, name: string, ns: Record<string, any>): void {
    let keys: string[];
    try {
      keys = Object.keys(ns).filter((k) => !k.startsWith("__"));
    } catch {
      return;
    }
    if (keys.length === 0) return;
    const signature = `${name}|${String(ns.version)}|${keys.join(",")}`;
    if (globalSignatures.get(ns) === signature) return;
    globalSignatures.set(ns, signature);
    const firstDirty = dirtyGlobals.size === 0;
    dirtyGlobals.set(ns, name);
    if (!firstDirty) return;
    win.setTimeout(() => {
      const pendingGlobals = Array.from(dirtyGlobals.entries());
      dirtyGlobals.clear();
      for (const [obj, nsName] of pendingGlobals) {
        try {
          const o = obj as Record<string, any>;
          const generation = generationOf(o);
          if (generation === "unknown") continue;
          sawSdk = true;
          ctx.emit({
            type: "sdk-global",
            namespace: nsName,
            generation,
            version: typeof o.version === "string" ? o.version : undefined,
            keys: Object.keys(o).filter((k) => !k.startsWith("__")),
          });
        } catch {
          /* ignore */
        }
      }
    }, 0);
  }

  function checkNamespaces(ctx: HookContext): void {
    for (const name of namespaces) {
      try {
        const value = (win as any)[name];
        if (isObjectLike(value)) {
          instrumentNamespace(ctx, name, value);
          // Re-install the trap: the v5 SDK deletes the global when it reloads.
          ctx.trapGlobal(name, (v) => instrumentNamespace(ctx, name, v));
        }
      } catch {
        /* ignore */
      }
    }
  }

  // ----------------------------------------------------------------------------------------
  // DOM and environment
  // ----------------------------------------------------------------------------------------

  function scanDom(ctx: HookContext): void {
    try {
      const doc = win.document;
      const report = (el: Element, kind: "message-attr" | "web-component") => {
        if (reportedElements.has(el)) return;
        reportedElements.add(el);
        const attrs: Record<string, string> = {};
        for (const attr of Array.from(el.attributes)) attrs[attr.name] = attr.value;
        ctx.emit({ type: "dom-element", kind, tag: el.localName, attrs, target: ctx.describeTarget(el) });
      };
      for (const el of Array.from(doc.querySelectorAll("[data-pp-message]"))) report(el, "message-attr");
      for (const el of Array.from(doc.querySelectorAll(WEB_COMPONENT_TAGS.join(",")))) report(el, "web-component");
    } catch {
      /* ignore */
    }
  }

  // Iframes come and go (a cart drawer, a checkout step), so this is looked at again every few
  // seconds for a while. Reading only: nothing in the page is touched.
  let frameSignature = "";
  let frameScans = 0;
  let frameTimer = false;
  function scanFrames(ctx: HookContext): void {
    try {
      const own = win.location.hostname;
      const counts = new Map<string, number>();
      // One rendered button is a `.paypal-buttons` element holding several iframes (the button
      // itself, its pre-render placeholder and a close detector), so containers are counted, not
      // iframes. (Checked against v5 5.0.585.)
      const buttonContainers = new Set<Element>();
      for (const el of Array.from(win.document.querySelectorAll("iframe"))) {
        const frame = el as HTMLIFrameElement;
        const parent = frame.parentElement;
        if (parent?.classList.contains("paypal-buttons")) {
          buttonContainers.add(parent);
          continue;
        }
        if (/^__zoid__paypal_buttons/.test(frame.name)) {
          buttonContainers.add(frame);
          continue;
        }
        let url: URL;
        try {
          url = new URL(frame.src);
        } catch {
          continue;
        }
        if (!/^https?:$/.test(url.protocol) || url.hostname === own) continue;
        if (/(^|\.)(paypal\.com|paypalobjects\.com)$/i.test(url.hostname)) continue;
        // Tracking pixels and hidden helper frames are not where a checkout button lives.
        const rect = frame.getBoundingClientRect();
        if (rect.width < 100 || rect.height < 25) continue;
        const site = `${url.protocol}//${url.hostname}`;
        counts.set(site, (counts.get(site) ?? 0) + 1);
      }
      const sites = Array.from(counts, ([site, count]) => ({ site, count })).sort((a, b) => a.site.localeCompare(b.site)).slice(0, 20);
      const paypalButtons = buttonContainers.size;
      const signature = JSON.stringify([sites, paypalButtons]);
      if (signature !== frameSignature && (frameSignature !== "" || sites.length > 0 || paypalButtons > 0)) {
        frameSignature = signature;
        ctx.emit({ type: "frame-evidence", sites, paypalButtons });
      }
    } catch {
      /* ignore */
    }
    if (!frameTimer && frameScans++ < 200) {
      frameTimer = true;
      win.setTimeout(() => {
        frameTimer = false;
        scanFrames(ctx);
      }, 3000);
    }
  }

  function scanEnvironment(ctx: HookContext): void {
    if (!sawSdk) return;
    const report = (env: "sandbox" | "production", source: string) => {
      const key = `${env}|${source}`;
      if (reportedEvidence.has(key)) return;
      reportedEvidence.add(key);
      ctx.emit({ type: "env-evidence", env, source });
    };
    // What the page is built with. Frameworks mount late, so this is looked for on every scan.
    try {
      for (const framework of detectFrameworks(win)) {
        const key = `framework|${framework.id}|${framework.version ?? ""}`;
        if (reportedEvidence.has(key)) continue;
        reportedEvidence.add(key);
        ctx.emit({ type: "framework-evidence", framework });
      }
    } catch {
      /* ignore */
    }
    // Braintree's Web SDK can load the PayPal SDK itself (paypalCheckout.loadPayPalSDK()).
    try {
      let version: string | undefined;
      let checkout = false;
      let seen = false;
      for (const script of Array.from(win.document.querySelectorAll("script[src]"))) {
        const m = /braintreegateway\.com\/web\/([\w.-]+)\/js\/([\w-]+?)(?:\.min)?\.js/i.exec((script as HTMLScriptElement).src);
        if (!m) continue;
        seen = true;
        version = version ?? m[1];
        if (m[2] === "paypal-checkout") checkout = true;
      }
      const key = `loader|braintree|${seen}|${checkout}`;
      if (seen && !reportedEvidence.has(key)) {
        reportedEvidence.add(key);
        ctx.emit({ type: "loader-evidence", library: "braintree-web", version, paypalCheckout: checkout, source: "script tags" });
      }
    } catch {
      /* ignore */
    }
    try {
      for (const frame of Array.from(win.document.querySelectorAll("iframe[src]"))) {
        let url: URL;
        try {
          url = new URL((frame as HTMLIFrameElement).src);
        } catch {
          continue;
        }
        if (/(^|\.)sandbox\.paypal\.com$/i.test(url.hostname)) report("sandbox", `iframe on ${url.hostname}`);
        else if (/^www\.paypal\.com$/i.test(url.hostname) && /^\/(smart|checkoutnow|credit-presentment|webapps|altpayfields)/.test(url.pathname)) {
          report("production", `iframe on ${url.hostname}`);
        }
      }
      for (const entry of win.performance.getEntriesByType("resource")) {
        const m = /^https?:\/\/([^/]+)\//.exec(entry.name);
        if (!m) continue;
        if (/(^|\.)sandbox\.paypal\.com$/i.test(m[1]) && !/\/web-sdk\/|\/sdk\/js/.test(entry.name)) {
          report("sandbox", `request to ${m[1]}`);
        }
      }
    } catch {
      /* ignore */
    }
  }

  // ----------------------------------------------------------------------------------------
  // Checkout window
  // ----------------------------------------------------------------------------------------

  // PayPal's button iframe opens the checkout popup itself, so the page never sees window.open.
  // What the page does get is the SDK's overlay: a `.paypal-checkout-sandbox` element added to
  // <body> while PayPal's window is open and removed when it closes. (Checked against v5 5.0.585.)
  let overlayObserver: MutationObserver | undefined;
  const openOverlays = new Map<Element, { windowId: number; context?: string }>();

  function overlayContext(el: Element): string | undefined {
    try {
      const frame = el.querySelector("iframe.paypal-checkout-sandbox-iframe") as HTMLIFrameElement | null;
      const overlay = frame?.contentDocument?.querySelector(".paypal-checkout-overlay");
      const m = overlay && /paypal-overlay-context-([\w-]+)/.exec(overlay.className);
      return m ? m[1] : undefined;
    } catch {
      return undefined;
    }
  }

  function isOverlay(node: Node): node is Element {
    return node.nodeType === 1 && typeof (node as Element).className === "string" && /(^|\s)paypal-checkout-sandbox(\s|$)/.test((node as Element).className);
  }

  function overlayOpened(ctx: HookContext, el: Element): void {
    if (openOverlays.has(el)) return;
    const state: { windowId: number; context?: string } = { windowId: ctx.nextId() };
    openOverlays.set(el, state);
    state.context = overlayContext(el);
    ctx.emit({ type: "checkout-window", windowId: state.windowId, phase: "open", context: state.context });
    if (!state.context) {
      // The overlay's content is written just after the element is added.
      win.setTimeout(() => {
        if (!openOverlays.has(el) || state.context) return;
        state.context = overlayContext(el);
        if (state.context) ctx.emit({ type: "checkout-window", windowId: state.windowId, phase: "info", context: state.context });
      }, 600);
    }
  }

  function watchCheckoutWindow(ctx: HookContext): void {
    if (overlayObserver) return;
    const body = win.document.body;
    if (!body) return;
    try {
      overlayObserver = new win.MutationObserver((records) => {
        try {
          for (const record of records) {
            for (const node of Array.from(record.addedNodes)) if (isOverlay(node)) overlayOpened(ctx, node);
            for (const node of Array.from(record.removedNodes)) {
              const state = openOverlays.get(node as Element);
              if (!state) continue;
              openOverlays.delete(node as Element);
              ctx.emit({ type: "checkout-window", windowId: state.windowId, phase: "close", context: state.context });
            }
          }
        } catch {
          /* ignore */
        }
      });
      overlayObserver.observe(body, { childList: true });
      for (const el of Array.from(body.children)) if (isOverlay(el)) overlayOpened(ctx, el);
    } catch {
      /* ignore */
    }
  }

  // ----------------------------------------------------------------------------------------
  // Hooks
  // ----------------------------------------------------------------------------------------

  return {
    id: "paypal",
    scriptUrlPatterns: SDK_SCRIPT_PATTERNS,
    vendorUrlPatterns: [/^https?:\/\/(?:[\w-]+\.)*paypal\.com\//i, /^https?:\/\/(?:[\w-]+\.)*paypalobjects\.com\//i],

    install(ctx) {
      ctx.trapGlobal("paypal", (value) => instrumentNamespace(ctx, "paypal", value));
    },

    onScript(ctx, script: ObservedScript) {
      sawSdk = true;
      const namespace = script.attrs["data-namespace"];
      // Any string is a valid global name (`data-namespace="cart-top_paypal-namespace"` is real), so
      // names that are not identifiers must be followed too.
      if (!namespace || namespace.length > 200) return;
      namespaces.add(namespace);
      // The v6 core warns about a "namespace conflict" if the custom global already exists, so a
      // v6 custom namespace is instrumented when the script has loaded instead of being trapped.
      if (!isV6ScriptUrl(script.src)) {
        ctx.trapGlobal(namespace, (value) => instrumentNamespace(ctx, namespace, value));
      }
    },

    onScriptLoad(ctx) {
      checkNamespaces(ctx);
      watchCheckoutWindow(ctx);
    },

    rescan(ctx) {
      checkNamespaces(ctx);
      watchCheckoutWindow(ctx);
      scanDom(ctx);
      scanEnvironment(ctx);
      scanFrames(ctx);
    },
  };
}
