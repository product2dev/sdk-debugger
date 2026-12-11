// @vitest-environment jsdom
import { beforeAll, describe, expect, it, vi } from "vitest";
import { startInstrumentation } from "../../src/inject/core";
import { createPayPalHooks } from "../../src/detectors/paypal/hooks";
import { MSG_MAIN, MSG_RELAY, type PpiEvent } from "../../src/shared/events";

/**
 * The instrumentation core and PayPal hooks, run against a hand-made SDK in jsdom. These tests are
 * about transparency: page code must see exactly what it would see without the inspector.
 */

const w = window as any;
const events: PpiEvent[] = [];
const fetchResponse = { status: 201, ok: true, headers: { get: () => "application/json" }, clone: () => ({ text: async () => '{"id":"O1"}' }) };
const originalFetch = vi.fn(async (..._args: unknown[]) => fetchResponse);

async function settle(): Promise<PpiEvent[]> {
  await new Promise((r) => setTimeout(r, 80));
  return events;
}

function ofType<T extends PpiEvent["type"]>(type: T): Extract<PpiEvent, { type: T }>[] {
  return events.filter((e) => e.type === type) as Extract<PpiEvent, { type: T }>[];
}

/** A minimal stand-in for the v5 SDK namespace. */
function makeSdk() {
  const calls: { thisArg: unknown; config: any }[] = [];
  const instances: any[] = [];
  function Buttons(this: unknown, config: any) {
    calls.push({ thisArg: this, config });
    if (config && config.explode) throw config.explode;
    const instance = {
      isEligible: () => true,
      render: (target: unknown) => (target === "#missing" ? Promise.reject(instance.renderError) : Promise.resolve(instance.renderValue)),
      close: () => Promise.resolve(),
      renderValue: { rendered: true },
      renderError: new Error("container not found"),
    };
    instances.push(instance);
    return instance;
  }
  Buttons.driver = (name: string) => `driver:${name}`;
  Buttons.staticValue = 42;
  return { sdk: { version: "5.0.1", Buttons, FUNDING: { PAYPAL: "paypal" } } as any, Buttons, calls, instances };
}

beforeAll(() => {
  w.fetch = originalFetch;
  window.addEventListener("message", (e: MessageEvent) => {
    if (e.data?.source === MSG_MAIN && e.data.kind === "events") events.push(...e.data.events);
  });
  startInstrumentation([createPayPalHooks(window as any)], window as any);
  window.dispatchEvent(new MessageEvent("message", { data: { source: MSG_RELAY, kind: "ready", settings: { captureBodies: false } }, source: window }));
});

describe("global trap", () => {
  it("installs only once", () => {
    const before = Object.getOwnPropertyDescriptor(window, "paypal")!.get;
    startInstrumentation([createPayPalHooks(window as any)], window as any);
    expect(Object.getOwnPropertyDescriptor(window, "paypal")!.get).toBe(before);
  });

  it("reads as undefined before the SDK loads and returns the SDK's own object afterwards", () => {
    expect(w.paypal).toBeUndefined();
    expect(typeof w.paypal).toBe("undefined");
    const { sdk } = makeSdk();
    w.paypal = sdk;
    expect(w.paypal).toBe(sdk);
    expect(w.paypal.FUNDING).toBe(sdk.FUNDING);
    expect(w.paypal.version).toBe("5.0.1");
  });

  it("instruments entry points that are added after the namespace object was assigned", () => {
    const { sdk, Buttons } = makeSdk();
    const ns: any = {};
    w.paypal = ns;
    ns.version = sdk.version;
    ns.Buttons = Buttons; // the real SDK assigns exports one by one
    expect(w.paypal.Buttons).not.toBe(Buttons);
    expect(w.paypal.Buttons.driver("x")).toBe("driver:x");
  });

  it("survives the SDK deleting and re-creating its namespace", () => {
    // What the real v5 script does when it is loaded a second time.
    delete w.paypal;
    const { sdk, Buttons } = makeSdk();
    w.paypal = sdk; // now a plain data property: the trap is gone
    expect(Object.getOwnPropertyDescriptor(window, "paypal")!.get).toBeUndefined();

    // The script's load event is captured before the page's own onload handlers run.
    const script = document.createElement("script");
    script.src = "https://www.paypal.com/sdk/js?client-id=test";
    document.head.appendChild(script);
    script.dispatchEvent(new Event("load"));

    expect(Object.getOwnPropertyDescriptor(window, "paypal")!.get).toBeTypeOf("function");
    expect(w.paypal).toBe(sdk);
    expect(w.paypal.Buttons).not.toBe(Buttons);
    expect(w.paypal.Buttons.driver("x")).toBe("driver:x");
  });
});

describe("factory wrapping is transparent", () => {
  it("keeps name, length, statics and `this`", () => {
    const { sdk, Buttons, calls } = makeSdk();
    w.paypal = sdk;
    const wrapped = w.paypal.Buttons;
    expect(wrapped.name).toBe("Buttons");
    expect(wrapped.length).toBe(1);
    expect(wrapped.driver("react")).toBe("driver:react");
    expect(wrapped.staticValue).toBe(42);
    expect(Object.keys(wrapped)).toEqual(Object.keys(Buttons));
    w.paypal.Buttons({});
    expect(calls[0].thisArg).toBe(sdk);
  });

  it("returns the SDK's own instance and passes non-callback options through untouched", () => {
    const { sdk, calls, instances } = makeSdk();
    w.paypal = sdk;
    const style = { color: "gold" };
    const config = { style, fundingSource: "paypal", createOrder: () => "ORDER" };
    const original = config.createOrder;
    const instance = w.paypal.Buttons(config);
    expect(instance).toBe(instances[0]);
    expect(calls[0].config.style).toBe(style);
    expect(calls[0].config.fundingSource).toBe("paypal");
    // The merchant's object is not modified; the SDK gets a copy with an instrumented callback.
    expect(config.createOrder).toBe(original);
    expect(calls[0].config).not.toBe(config);
    expect(calls[0].config.createOrder).not.toBe(original);
    expect(Object.keys(calls[0].config)).toEqual(Object.keys(config));
  });

  it("passes unusual arguments straight through", () => {
    const { sdk, calls } = makeSdk();
    w.paypal = sdk;
    w.paypal.Buttons();
    w.paypal.Buttons(null);
    const frozen = Object.freeze({ style: { color: "blue" } });
    w.paypal.Buttons(frozen);
    expect(calls.map((c) => c.config)).toEqual([undefined, null, frozen]);
    expect(calls[2].config).toBe(frozen); // nothing to wrap, so not even copied
  });

  it("rethrows the SDK's own error object", () => {
    const { sdk } = makeSdk();
    w.paypal = sdk;
    const boom = new TypeError("Invalid style");
    let caught: unknown;
    try {
      w.paypal.Buttons({ explode: boom });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(boom);
  });

  it("works with `new`", () => {
    const { sdk } = makeSdk();
    class Marks {
      config: unknown;
      constructor(config: unknown) {
        this.config = config;
      }
      render() {
        return Promise.resolve();
      }
    }
    sdk.Marks = Marks;
    w.paypal = sdk;
    const marks = new w.paypal.Marks({ fundingSource: "paypal" });
    expect(marks).toBeInstanceOf(Marks);
    expect(marks.config).toEqual({ fundingSource: "paypal" });
  });

  it("still works when the instance cannot be instrumented", () => {
    const { sdk } = makeSdk();
    const locked = Object.freeze({ render: () => Promise.resolve("ok"), isEligible: () => true });
    sdk.Buttons = () => locked;
    w.paypal = sdk;
    const instance = w.paypal.Buttons({});
    expect(instance).toBe(locked);
    return expect(instance.render("#x")).resolves.toBe("ok");
  });
});

describe("render()", () => {
  it("resolves and rejects exactly like the original, and is recorded with its target", async () => {
    document.body.innerHTML = '<div id="container"></div><div id="hidden" style="display:none"><div id="inner"></div></div>';
    const { sdk, instances } = makeSdk();
    w.paypal = sdk;
    events.length = 0;
    const a = w.paypal.Buttons({});
    await expect(a.render("#container")).resolves.toBe(instances[0].renderValue);
    const b = w.paypal.Buttons({});
    await expect(b.render("#missing")).rejects.toBe(instances[1].renderError);
    const c = w.paypal.Buttons({});
    await c.render(document.getElementById("inner"));
    await settle();

    const calls = ofType("component-method").filter((e) => e.method === "render");
    expect(calls).toHaveLength(3);
    expect(calls[0].target).toMatchObject({ kind: "selector", selector: "#container", exists: true, matchCount: 1 });
    expect(calls[1].target).toMatchObject({ kind: "selector", selector: "#missing", exists: false });
    expect(calls[2].target).toMatchObject({ kind: "element", selector: "div#inner", exists: true, visible: false });
    expect(calls[2].target!.hiddenReason).toContain("display: none");
    const results = ofType("component-method-result").filter((e) => e.method === "render");
    expect(results.map((r) => r.outcome)).toEqual(["resolved", "rejected", "resolved"]);
    expect(results[1].error!.message).toBe("container not found");
  });

  it("gives repeated renders into one element the same element id", async () => {
    document.body.innerHTML = '<div id="again"></div>';
    const { sdk } = makeSdk();
    w.paypal = sdk;
    events.length = 0;
    await w.paypal.Buttons({}).render("#again");
    await w.paypal.Buttons({}).render(document.getElementById("again"));
    await settle();
    const ids = ofType("component-method").map((e) => e.target!.elementId);
    expect(ids[0]).toBeDefined();
    expect(ids[0]).toBe(ids[1]);
  });
});

describe("callbacks", () => {
  it("preserves this, arguments, return values and thrown errors, and logs each call", async () => {
    const { sdk, calls } = makeSdk();
    w.paypal = sdk;
    events.length = 0;
    const seen: unknown[] = [];
    const orderPromise = Promise.resolve("ORDER-9");
    const failure = new Error("merchant bug");
    w.paypal.Buttons({
      createOrder(this: unknown, data: unknown, actions: unknown) {
        seen.push(this, data, actions);
        return orderPromise;
      },
      onCancel() {
        throw failure;
      },
      onClick: () => "sync value",
    });
    const passed = calls[0].config;
    const self = { sdkInternal: true };
    const data = { paymentSource: "paypal" };
    const actions = { order: { create: () => Promise.resolve("X") } };

    expect(passed.createOrder.call(self, data, actions)).toBe(orderPromise);
    expect(seen).toEqual([self, data, actions]);
    expect(passed.onClick()).toBe("sync value");
    expect(() => passed.onCancel()).toThrow(failure);

    await settle();
    const ends = ofType("callback-end");
    expect(ends.find((e) => e.name === "createOrder")).toMatchObject({ outcome: "resolved", wasAsync: true, value: "ORDER-9" });
    expect(ends.find((e) => e.name === "onClick")).toMatchObject({ outcome: "returned", wasAsync: false, value: "sync value" });
    expect(ends.find((e) => e.name === "onCancel")).toMatchObject({ outcome: "threw", error: { name: "Error", message: "merchant bug" } });
    expect(ofType("callback-start").find((e) => e.name === "createOrder")!.args[0]).toEqual({ paymentSource: "paypal" });
  });

  it("captures the merchant's original source, not the wrapper's", async () => {
    const { sdk } = makeSdk();
    w.paypal = sdk;
    events.length = 0;
    w.paypal.Buttons({ createOrder: () => fetch("/api/unique-marker-endpoint") });
    await settle();
    const config = ofType("component-create")[0].config as any;
    expect(config.createOrder.$t).toBe("fn");
    expect(config.createOrder.src).toContain("/api/unique-marker-endpoint");
  });

  it("records actions.order.* calls without changing what they return", async () => {
    const { sdk, calls } = makeSdk();
    w.paypal = sdk;
    events.length = 0;
    w.paypal.Buttons({
      createOrder: (_data: unknown, actions: any) => actions.order.create({ purchase_units: [{ amount: { currency_code: "EUR", value: "5.00" } }] }),
    });
    const created = Promise.resolve("CLIENT-ORDER");
    const actions = { order: { create: vi.fn(() => created) }, redirect: () => undefined };
    const originalCreate = actions.order.create;
    expect(calls[0].config.createOrder({}, actions)).toBe(created);
    expect(originalCreate).toHaveBeenCalledWith({ purchase_units: [{ amount: { currency_code: "EUR", value: "5.00" } }] });
    await settle();
    const [action] = ofType("action-call");
    expect(action.path).toBe("order.create");
    expect((action.args[0] as any).purchase_units[0].amount.currency_code).toBe("EUR");
  });

  it("attributes fetch calls made inside a callback, and returns the page's own response", async () => {
    const { sdk, calls } = makeSdk();
    w.paypal = sdk;
    events.length = 0;
    originalFetch.mockClear();
    let response: unknown;
    w.paypal.Buttons({
      createOrder: async () => {
        response = await w.fetch("/api/orders", { method: "POST", body: '{"secret":"body"}' });
        return "O1";
      },
    });
    await calls[0].config.createOrder();
    await w.fetch("/unrelated/analytics");
    await settle();

    expect(response).toBe(fetchResponse);
    expect(originalFetch).toHaveBeenCalledWith("/api/orders", { method: "POST", body: '{"secret":"body"}' });
    const network = ofType("network");
    expect(network.map((n) => n.phase)).toEqual(["start", "end"]);
    expect(network[0]).toMatchObject({ method: "POST", callback: "createOrder", attribution: "sync", api: "fetch" });
    expect(network[0].url).toMatch(/\/api\/orders$/);
    expect(network[1]).toMatchObject({ status: 201, ok: true });
    // Bodies are off by default, and requests outside callbacks are not reported at all.
    expect(JSON.stringify(network)).not.toContain("secret");
    expect(JSON.stringify(network)).not.toContain("analytics");
  });

  it("propagates fetch failures unchanged", async () => {
    const failure = new TypeError("Failed to fetch");
    originalFetch.mockRejectedValueOnce(failure);
    await expect(w.fetch("/down")).rejects.toBe(failure);
  });
});

describe("card data", () => {
  it("never leaves the page, even inside config or callback arguments", async () => {
    const { sdk, calls } = makeSdk();
    w.paypal = sdk;
    events.length = 0;
    w.paypal.Buttons({ prefill: { card: { number: "4111111111111111", cvv: "123" } }, onApprove: () => undefined });
    calls[0].config.onApprove({ note: "paid with 4111 1111 1111 1111", security_code: "999" });
    await settle();
    const text = JSON.stringify(events);
    expect(text).not.toContain("4111");
    expect(text).not.toContain('"123"');
    expect(text).not.toContain("999");
  });
});

describe("custom namespaces and script detection", () => {
  it("reports SDK scripts and instruments a v5 data-namespace global", async () => {
    events.length = 0;
    const script = document.createElement("script");
    script.src = "https://www.paypal.com/sdk/js?client-id=test&currency=EUR";
    script.setAttribute("data-namespace", "acmePay");
    script.setAttribute("data-page-type", "cart");
    document.head.appendChild(script);
    await settle();

    const [seen] = ofType("sdk-script");
    expect(seen.src).toBe("https://www.paypal.com/sdk/js?client-id=test&currency=EUR");
    expect(seen.attrs).toEqual({ "data-namespace": "acmePay", "data-page-type": "cart" });
    expect(seen.insertedBy).toBe("dynamic");

    const { sdk, Buttons } = makeSdk();
    w.acmePay = sdk;
    expect(w.acmePay).toBe(sdk);
    expect(w.acmePay.Buttons).not.toBe(Buttons);
    w.acmePay.Buttons({});
    await settle();
    expect(ofType("component-create")[0]).toMatchObject({ api: "Buttons", namespace: "acmePay", generation: "v5" });
  });

  it("instruments a namespace that is not a valid identifier (hyphens)", async () => {
    events.length = 0;
    const name = "payments-buttons-cart-checkout-top_paypal-namespace";
    const script = document.createElement("script");
    script.src = "https://www.paypal.com/sdk/js?client-id=test&components=buttons";
    script.setAttribute("data-namespace", name);
    document.head.appendChild(script);
    await settle();

    const { sdk, Buttons } = makeSdk();
    w[name] = sdk;
    expect(w[name]).toBe(sdk);
    expect(w[name].Buttons).not.toBe(Buttons);
    w[name].Buttons({ createOrder: () => "ORDER-1" });
    await settle();
    expect(ofType("component-create")[0]).toMatchObject({ api: "Buttons", namespace: name, generation: "v5" });
  });

  it("does not pre-create a v6 custom namespace (the v6 core would warn about a conflict)", async () => {
    const script = document.createElement("script");
    script.src = "https://www.sandbox.paypal.com/web-sdk/v6/core";
    script.setAttribute("data-namespace", "ppv6");
    document.head.appendChild(script);
    await settle();
    expect("ppv6" in window).toBe(false);
  });

  it("ignores scripts that are not the PayPal SDK", async () => {
    events.length = 0;
    const script = document.createElement("script");
    script.src = "https://cdn.example.com/paypal-helper.js";
    document.head.appendChild(script);
    await settle();
    expect(ofType("sdk-script")).toEqual([]);
  });
});

describe("page load milestones", () => {
  it("are reported at the time they happened, once an SDK has been seen", async () => {
    // jsdom keeps no navigation or paint records, so nothing is reported here; the events are
    // exercised in the browser tests. What matters is that their absence breaks nothing.
    await settle();
    for (const e of ofType("page-timing")) expect(e.pt).toBeGreaterThan(0);
  });
});

describe("who added the SDK script", () => {
  it("records the page code that set the script's address, and leaves the property as it was", async () => {
    events.length = 0;
    const descriptor = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, "src")!;
    expect(descriptor.set!.name).toBe("set src");
    expect(descriptor.get!.name).toBe("get src");

    function loadPayPal(): HTMLScriptElement {
      const script = document.createElement("script");
      script.src = "https://www.paypal.com/sdk/js?client-id=test&components=buttons&marker=stack";
      return script;
    }
    const script = loadPayPal();
    expect(script.src).toBe("https://www.paypal.com/sdk/js?client-id=test&components=buttons&marker=stack");
    expect(script.getAttribute("src")).toBe(script.src);
    document.head.appendChild(script);
    await settle();

    const seen = ofType("sdk-script").find((e) => e.src.includes("marker=stack"))!;
    expect(seen.insertedBy).toBe("dynamic");
    // Outside the extension the inspector's own frames are not recognisable, so they are still here.
    expect(seen.stack!.some((frame) => frame.fn === "loadPayPal")).toBe(true);
    expect(seen.softNavigation).toBe(false);
  });

  it("does not look at scripts that are not an SDK's, or stringify what the page assigns", () => {
    let calls = 0;
    const odd = { toString: () => (calls++, "https://shop.example.com/app.js") };
    const script = document.createElement("script");
    (script as any).src = odd;
    expect(calls).toBe(1);
    expect(script.src).toBe("https://shop.example.com/app.js");
  });

  it("notes a route change that happened before the script was added", async () => {
    events.length = 0;
    const before = location.pathname + location.search;
    history.pushState({}, "", "/basket");
    const script = document.createElement("script");
    script.src = "https://www.paypal.com/sdk/js?client-id=test&marker=route";
    document.head.appendChild(script);
    await settle();
    history.pushState({}, "", before);
    expect(ofType("sdk-script").find((e) => e.src.includes("marker=route"))!.softNavigation).toBe(true);
  });
});

describe("v6", () => {
  it("instruments createInstance, session factories and start() without changing results", async () => {
    events.length = 0;
    const session = {
      start: vi.fn((_options: unknown, orderPromise: Promise<unknown>) => orderPromise.then(() => undefined)),
      cancel: () => undefined,
    };
    const instance = {
      createPayPalOneTimePaymentSession: vi.fn((_options: any) => session),
      findEligibleMethods: async () => ({ isEligible: (s: string) => s === "paypal" }),
      updateLocale: () => "updated",
    };
    const createInstance = vi.fn(async (_options: unknown) => instance);
    w.paypal = { version: "6.1.0", createInstance };

    const options = { clientId: "AbCdEf123456", components: ["paypal-payments"], pageType: "checkout" };
    const resolved = await w.paypal.createInstance(options);
    expect(resolved).toBe(instance);
    expect(createInstance).toHaveBeenCalledWith(options);

    const methods = await resolved.findEligibleMethods();
    expect(methods.isEligible("paypal")).toBe(true);
    expect(methods.isEligible("venmo")).toBe(false);
    expect(resolved.updateLocale("fr-FR")).toBe("updated");

    const onApprove = vi.fn();
    const made = resolved.createPayPalOneTimePaymentSession({ onApprove });
    expect(made).toBe(session);
    const orderPromise = Promise.resolve({ orderId: "V6-ORDER" });
    await made.start({ presentationMode: "auto" }, orderPromise);
    expect(session.start.mock.calls[0][0]).toEqual({ presentationMode: "auto" });
    expect(session.start.mock.calls[0][1]).toBe(orderPromise);

    await settle();
    const creates = ofType("component-create");
    expect(creates.map((c) => [c.api, c.generation])).toEqual([
      ["createInstance", "v6"],
      ["createPayPalOneTimePaymentSession", "v6"],
    ]);
    expect(creates[1].parentId).toBe(creates[0].componentId);
    expect((creates[0].config as any).pageType).toBe("checkout");
    const methodNames = ofType("component-method").map((m) => m.method);
    expect(methodNames).toEqual(expect.arrayContaining(["createInstance", "findEligibleMethods", "eligibility.isEligible", "updateLocale", "start"]));
    expect(ofType("callback-end").find((e) => e.name === "start() order promise")).toMatchObject({ outcome: "resolved", value: { orderId: "V6-ORDER" } });
  });

  it("propagates createInstance rejections unchanged", async () => {
    const failure = new Error("createInstance parameters are invalid");
    w.paypal = { version: "6.1.0", createInstance: async () => Promise.reject(failure) };
    await expect(w.paypal.createInstance({})).rejects.toBe(failure);
  });

  it("instruments v6 living at paypal.v6 next to v5", async () => {
    events.length = 0;
    const { sdk } = makeSdk();
    const instance = { updateLocale: () => undefined };
    sdk.v6 = { version: "6.1.0", createInstance: async () => instance };
    w.paypal = sdk;
    expect(await w.paypal.v6.createInstance({ clientId: "x" })).toBe(instance);
    await settle();
    // (Events from the previous test may still be arriving, so look this one up by namespace.)
    expect(ofType("component-create").find((c) => c.namespace === "paypal.v6")).toMatchObject({ api: "createInstance", generation: "v6" });
  });
});
