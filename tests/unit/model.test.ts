import { describe, expect, it } from "vitest";
import { buildModel, isProductionHost, looksLikeForwarder, renders, sdkLoader } from "../../src/analysis/model";
import { buildJsonReport, buildMarkdownReport, toPlain } from "../../src/analysis/report";
import { describePayPal, summarizePayPal } from "../../src/detectors/paypal/summary";
import { redactEvents } from "../../src/shared/redact";
import { runLint } from "../../src/analysis/lint";
import { Log, SDK, fn, healthyLog, visibleTarget } from "./helpers";

describe("buildModel", () => {
  it("folds events into loads, components, invocations and a timeline", () => {
    const { log, buttons } = healthyLog("client-id=test&currency=USD&components=buttons,messages");
    log.callback(buttons, "createOrder", { value: "ORDER1", network: [{ url: "https://shop.example.com/api/orders", status: 201 }] });
    log.callback(buttons, "onApprove", { args: [{ orderID: "ORDER1" }], actions: [{ path: "order.capture" }] });
    const model = log.model();

    expect(model.detected).toBe(true);
    expect(model.generations).toEqual(["v5"]);
    expect(model.env).toBe("sandbox");
    expect(model.loads).toHaveLength(1);
    expect(model.loads[0]).toMatchObject({ loaded: true, loadMs: 40 });

    const [b, m] = model.components;
    expect(b.label).toBe("Buttons #1");
    expect(m.label).toBe("Messages #1");
    expect(b.callbacks.map((c) => c.name)).toEqual(["createOrder", "onApprove", "onCancel", "onError"]);
    expect(b.callSite).toEqual({ url: "https://shop.example.com/static/app.min.js", line: 1, col: 1200 });
    expect(renders(b)).toHaveLength(1);
    expect(renders(b)[0].outcome).toBe("resolved");

    const [create, approve] = b.invocations;
    expect(create).toMatchObject({ name: "createOrder", outcome: "resolved", value: "ORDER1" });
    expect(create.network[0]).toMatchObject({ method: "POST", status: 201, finished: true, attribution: "sync" });
    expect(approve.actionCalls.map((a) => a.path)).toEqual(["order.capture"]);

    const titles = model.timeline.map((t) => t.title);
    expect(titles[0]).toBe("Page started loading");
    expect(titles[1]).toContain("SDK script found in HTML (v5)");
    expect(titles).toContain("paypal.Buttons() → Buttons #1");
    expect(titles).toContain("Buttons #1 → createOrder called");
    expect(titles).toContain("POST /api/orders → 201");
    expect(titles).toContain("Buttons #1 → onApprove: actions.order.capture()");
    const offsets = model.timeline.map((t) => t.offsetMs);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    expect(offsets[0]).toBe(0);
  });

  it("measures the timeline from the start of the page load and places the SDK download on it", () => {
    const base = 1_700_000_000_000;
    const ev = (pt: number, rest: Record<string, unknown>) => ({ seq: pt, t: base + pt, pt, detector: "paypal", frameUrl: "https://shop.example.com/", isTop: true, frameId: 0, ...rest });
    const model = buildModel(
      [
        ev(400, { type: "sdk-script", scriptId: 1, src: `${SDK}?client-id=test`, attrs: {}, insertedBy: "parser", async: false, defer: false, inHead: true }),
        ev(650, { type: "sdk-script-loaded", scriptId: 1, ok: true, durationMs: 250, fetchStartPt: 380, responseEndPt: 600 }),
      ] as any,
      "https://shop.example.com/",
    );
    expect(model.pageStartKnown).toBe(true);
    expect(model.startT).toBe(base);
    expect(model.timeline.map((t) => [t.offsetMs, t.title, t.durationMs])).toEqual([
      [0, "Page started loading", undefined],
      [380, "SDK script download started", undefined],
      [400, "SDK script found in HTML (v5)", undefined],
      [600, "SDK script downloaded", 220],
      [650, "SDK script finished running", 250],
    ]);
    expect(model.loads[0]).toMatchObject({ t: base + 400, fetchStartT: base + 380, responseEndT: base + 600, loadedT: base + 650 });
  });

  it("counts repeated components and keeps frames apart", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=test`);
    const a = log.component("Buttons");
    const b = log.component("Buttons");
    // Same ids, different frame.
    const other = new Log();
    const c = other.component("Buttons");
    const events = [...log.events, ...other.events.map((e) => ({ ...e, frameId: 7, isTop: false }))];
    const model = buildModel(events, log.pageUrl);
    expect(model.components.map((x) => x.label).sort()).toEqual(["Buttons #1", "Buttons #2", "Buttons #3"]);
    expect(new Set(model.components.map((x) => x.uid)).size).toBe(3);
    expect(model.components.find((x) => x.frameId === 7)!.uid).toBe(`7:${c}`);
    expect([a, b]).toHaveLength(2);
  });

  it("links v6 sessions to their instance and attaches adopted requests", () => {
    const log = new Log();
    log.script("https://www.sandbox.paypal.com/web-sdk/v6/core");
    // The client-token request started before createInstance() and is attributed afterwards,
    // so its event carries an earlier timestamp than the component it belongs to.
    const instance = log.component("createInstance", { clientToken: "tok", components: ["paypal-payments"] }, { generation: "v6" });
    const createEvent = log.events[log.events.length - 1];
    log.raw({ type: "network", requestId: 99, phase: "start", api: "fetch", method: "GET", url: "https://shop.example.com/api/client-token", componentId: instance, callback: "before createInstance (client token)", attribution: "adopted" } as any);
    log.events[log.events.length - 1].t = createEvent.t - 200;
    const session = log.component("createPayPalOneTimePaymentSession", { onApprove: fn("()=>{}") }, { generation: "v6", parentId: instance });
    log.method(session, "start", { args: [{ presentationMode: "auto" }], outcome: "resolved" });
    log.callback(session, "start() order promise", { value: { orderId: "O1" } });

    const model = log.model();
    expect(model.env).toBe("sandbox");
    const [inst, sess] = model.components;
    expect(inst.network.map((n) => n.url)).toEqual(["https://shop.example.com/api/client-token"]);
    expect(sess.parentUid).toBe(inst.uid);
    expect(sess.invocations[0].name).toBe("start() order promise");
  });

  it("derives the environment from runtime evidence when the URL cannot tell", () => {
    const { log } = healthyLog();
    expect(log.model().env).toBe("unknown");
    log.env("production", "iframe on www.paypal.com");
    expect(log.model().env).toBe("production");
    log.env("sandbox");
    expect(log.model().env).toBe("sandbox");
  });

  it("marks failed loads, hidden targets and failed callbacks in the timeline", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=test`, {}, { ok: false });
    const c = log.component("Buttons", { createOrder: fn("()=>1") });
    log.render(c, { kind: "selector", selector: "#gone", exists: false }, { outcome: "rejected", error: { name: "Error", message: "missing" } });
    log.callback(c, "createOrder", { outcome: "threw", error: { name: "Error", message: "boom" } });
    const errors = log.model().timeline.filter((t) => t.level === "error").map((t) => t.title);
    expect(errors).toEqual(expect.arrayContaining(["SDK script failed to load", "Buttons #1.render()", "Buttons #1 → createOrder threw"]));
  });

  it("is not detected with no events", () => {
    const model = buildModel([], "https://shop.example.com/");
    expect(model.detected).toBe(false);
    expect(model.timeline).toEqual([]);
  });
});

describe("forwarding-wrapper detection", () => {
  it("recognises react-paypal-js style proxies", () => {
    expect(looksLikeForwarder("function(){for(var n=[],r=0;r<arguments.length;r++)n[r]=arguments[r];return e[t].apply(e,n)}")).toBe(true);
    expect(looksLikeForwarder("(...args) => propsRef.current[key](...args)")).toBe(true);
    expect(looksLikeForwarder("(...a)=>e.current.createOrder(...a)")).toBe(true);
  });

  it("does not flag real callbacks", () => {
    expect(looksLikeForwarder('async function n(){const n=await r("/api/orders",{cart:t});return n.id}')).toBe(false);
    expect(looksLikeForwarder("function(e,n){return n.order.create({purchase_units:[]})}")).toBe(false);
    expect(looksLikeForwarder('()=>fetch("/api/orders",{method:"POST"}).then(e=>e.json())')).toBe(false);
  });
});

describe("isProductionHost", () => {
  it.each([
    ["https://www.acme-store.com/checkout", true],
    ["https://shop.example.co.uk/", true],
    ["http://localhost:3000/", false],
    ["http://127.0.0.1:8080/", false],
    ["https://staging.acme.com/", false],
    ["https://acme-dev.myshopify.com/", false],
    ["https://qa.acme.com/", false],
    ["https://acme.test/", false],
    ["https://my-app.vercel.app/", false],
    ["file:///Users/me/index.html", false],
    ["not a url", false],
    ["https://www.contest.com/", true],
  ])("%s → %s", (url, expected) => {
    expect(isProductionHost(url)).toBe(expected);
  });
});

describe("who loaded the SDK", () => {
  const TAGGED = { "data-sdk-integration-source": "BRAINTREE_WEB_SDK", "data-page-type": "checkout", "data-client-metadata-id": "abc" };

  it("recognises a script inserted by Braintree's loadPayPalSDK() from its tag", () => {
    const log = new Log();
    log.script(`${SDK}?components=buttons&intent=capture&currency=USD&client-id=test`, TAGGED, { insertedBy: "dynamic" });
    const model = log.model();
    expect(model.loads[0].parsed.wrapper).toBe("braintree-web");
    expect(sdkLoader(model, model.loads[0])).toMatchObject({ library: "braintree-web", name: "Braintree Web SDK", confidence: "certain" });
    expect(summarizePayPal(model)).toContain("loaded by the Braintree Web SDK");
  });

  it("says probably when Braintree's PayPal Checkout is on the page but the script is not tagged", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=test`, {}, { insertedBy: "dynamic" });
    log.raw({ type: "loader-evidence", library: "braintree-web", version: "3.90.0", paypalCheckout: true, source: "script tags" } as any);
    const model = log.model();
    const loader = sdkLoader(model, model.loads[0]);
    expect(loader).toMatchObject({ library: "braintree-web", confidence: "likely" });
    expect(loader.reason).toContain("3.90.0");
    expect(summarizePayPal(model)).toContain("probably loaded by the Braintree Web SDK");
  });

  it("does not credit Braintree for a script written in the HTML, or without its PayPal Checkout component", () => {
    const inHtml = new Log();
    inHtml.script(`${SDK}?client-id=test`);
    inHtml.raw({ type: "loader-evidence", library: "braintree-web", paypalCheckout: true, source: "script tags" } as any);
    expect(sdkLoader(inHtml.model(), inHtml.model().loads[0])).toMatchObject({ library: "page", name: "the page's HTML" });

    const noCheckout = new Log();
    noCheckout.script(`${SDK}?client-id=test`, {}, { insertedBy: "dynamic" });
    noCheckout.raw({ type: "loader-evidence", library: "braintree-web", paypalCheckout: false, source: "script tags" } as any);
    const model = noCheckout.model();
    expect(sdkLoader(model, model.loads[0])).toMatchObject({ library: "page", name: "the page's own script" });
    expect(summarizePayPal(model)).not.toContain("Braintree");
  });

  it("names the other loader libraries", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=test`, { "data-react-paypal-script-id": "react-paypal-js-1" }, { insertedBy: "dynamic" });
    expect(sdkLoader(log.model(), log.model().loads[0])).toMatchObject({ library: "react-paypal-js", confidence: "certain" });
  });
});

describe("summary", () => {
  it("describes a server-side v5 integration in plain English", () => {
    const { log, buttons } = healthyLog("client-id=test&currency=USD&components=buttons,messages&enable-funding=venmo");
    log.callback(buttons, "createOrder", { value: "ORDER1", network: [{ url: "https://shop.example.com/api/orders", status: 201 }] });
    log.callback(buttons, "onApprove", { args: [{ orderID: "ORDER1" }], network: [{ url: "https://shop.example.com/api/orders/ORDER1/capture" }] });
    const text = summarizePayPal(log.model());
    expect(text).toContain("PayPal JavaScript SDK v5");
    expect(text).toContain("sandbox environment");
    expect(text).toContain("currency USD");
    expect(text).toContain("Framework: Vanilla JavaScript.");
    expect(text).toContain("Integration: Direct SDK calls.");
    expect(text).toContain("Order creation: On the merchant's server (POST /api/orders).");
    expect(text).toContain("After approval: Calls the merchant's server (POST /api/orders/{orderID}/capture).");
    expect(text).toContain("Pay Later messaging: Present.");
  });

  it("describes client-side orders, wrappers and custom namespaces", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=test`, { "data-namespace": "acmePay", "data-react-paypal-script-id": "react-paypal-js-x" }, { insertedBy: "dynamic" });
    const c = log.component("Buttons", { fundingSource: "paylater", createOrder: fn("()=>1") }, { namespace: "acmePay" });
    log.callback(c, "createOrder", { actions: [{ path: "order.create", args: [{}] }] });
    const text = summarizePayPal(log.model());
    expect(text).toContain("loaded through the react-paypal-js library");
    expect(text).toContain("Integration: PayPal's react-paypal-js library.");
    expect(text).toContain("Order creation: In the browser, with actions.order.create().");
  });

  it("describes a v6 integration", () => {
    const log = new Log();
    log.script("https://www.paypal.com/web-sdk/v6/core");
    log.global("paypal", "v6", ["createInstance", "version"]);
    const instance = log.component("createInstance", { clientId: "AbC", components: ["paypal-payments"] }, { generation: "v6" });
    const session = log.component("createPayPalOneTimePaymentSession", { onApprove: fn("()=>{}") }, { generation: "v6", parentId: instance });
    log.method(session, "start", { args: [{ presentationMode: "auto" }], outcome: "resolved" });
    const text = summarizePayPal(log.model());
    expect(text).toContain("PayPal Web SDK v6");
    expect(text).toContain("production environment");
    expect(text).toContain("createInstance(): With a client ID and the paypal-payments component.");
    expect(text).toContain("Presentation mode: auto.");
  });

  it("splits the description into a headline, table facts and next steps", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=test&disable-funding=card,credit,venmo`, {}, { insertedBy: "dynamic" });
    log.component("Buttons", { createOrder: fn("()=>1") });
    const summary = describePayPal(log.model());
    expect(summary.headline).toMatch(/^This page uses the PayPal JavaScript SDK v5.*\.$/);
    const fact = (id: string) => summary.facts.find((f) => f.id === id);
    expect(fact("framework")?.values).toEqual(["Vanilla JavaScript"]);
    expect(fact("integration")?.values).toEqual(["Direct SDK calls"]);
    expect(fact("configuration")?.values).toEqual(["currency USD (default) · intent capture (default)"]);
    expect(fact("order-creation")).toMatchObject({ values: ["Not known yet"], note: "createOrder has not run" });
    // One prompt for what has not run yet, kept apart from the facts.
    expect(summary.next).toEqual([
      "createOrder has not run yet, so how the order is created is not known. Start a checkout on the page to capture it.",
    ]);
  });

  it("names the library the merchant integrates through", () => {
    const integration = (attrs: Record<string, string>) => {
      const log = new Log();
      log.script(`${SDK}?client-id=test`, attrs, { insertedBy: "dynamic" });
      return describePayPal(log.model()).facts.find((f) => f.id === "integration")?.values[0];
    };
    expect(integration({})).toBe("Direct SDK calls");
    expect(integration({ "data-react-paypal-script-id": "react-paypal-js-1" })).toBe("PayPal's react-paypal-js library");
  });

  it("names the framework the page is built with", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=test`);
    log.raw({ type: "framework-evidence", framework: { id: "next", name: "Next.js", base: "react", source: "window.__NEXT_DATA__" } } as any);
    log.raw({ type: "framework-evidence", framework: { id: "react", name: "React", version: "18.3.1", source: "a React root in the page" } } as any);
    const fact = describePayPal(log.model()).facts.find((f) => f.id === "framework");
    expect(fact).toMatchObject({ values: ["Next.js (React 18.3.1)"], note: "found window.__NEXT_DATA__" });
  });

  it("says so when nothing is detected or nothing has run", () => {
    expect(summarizePayPal(buildModel([], "https://x.example/"))).toMatch(/No PayPal SDK/);
    const log = new Log();
    log.script(`${SDK}?client-id=test`);
    const summary = describePayPal(log.model());
    expect(summary.facts.map((f) => f.id)).toEqual(["integration", "framework", "configuration"]);
    expect(summary.next).toEqual([]);
  });
});

describe("reports", () => {
  function input(redacted: boolean) {
    const { log, buttons } = healthyLog("client-id=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789&currency=USD&components=buttons,messages");
    log.callback(buttons, "onApprove", {
      args: [{ orderID: "ORDER1", payerID: "PAYERXYZ", facilitatorAccessToken: "A21AAsecrettoken" }],
      outcome: "rejected",
      error: { name: "Error", message: "capture failed for jane@example.com" },
      network: [{ url: "https://shop.example.com/api/orders/ORDER1/capture", status: 500 }],
    });
    const events = redacted ? redactEvents(log.events) : log.events;
    const model = buildModel(events, log.pageUrl);
    // As in the panel: issues are computed from the (possibly redacted) model.
    return { model, issues: runLint(model, { now: log.now + 1000 }), findings: [], redacted, generatedAt: "2026-11-18T00:00:00.000Z" };
  }

  it("builds a Markdown report with every section", () => {
    const md = buildMarkdownReport(input(true));
    for (const heading of ["# PayPal integration report", "## Summary", "## Issues", "## SDK loads", "## Components", "## Timeline"]) {
      expect(md).toContain(heading);
    }
    expect(md).toContain("### ERROR: onApprove returned a promise that rejected (Buttons #1)");
    expect(md).toContain("| `currency` | `USD` |");
    expect(md).toContain("#### createOrder");
    expect(md).toContain("`POST https://shop.example.com/api/orders/ORDER1/capture` → 500");
  });

  it("redacts by default and says so", () => {
    const md = buildMarkdownReport(input(true));
    expect(md).toContain("Redaction:** on");
    expect(md).not.toContain("PAYERXYZ");
    expect(md).not.toContain("A21AAsecrettoken");
    expect(md).not.toContain("jane@example.com");
    // The client ID is public and stays in full.
    expect(md).toContain("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");
    const json = JSON.stringify(buildJsonReport(input(true)));
    expect(json).not.toContain("PAYERXYZ");
    expect(json).not.toContain("jane@example.com");
    expect(JSON.parse(json).redacted).toBe(true);
  });

  it("includes raw values only when asked, and labels the report", () => {
    const md = buildMarkdownReport(input(false));
    expect(md).toContain("Redaction:** OFF");
    expect(md).toContain("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");
    expect(md).toContain("jane@example.com");
  });

  it("produces a JSON report that round-trips", () => {
    const report = JSON.parse(JSON.stringify(buildJsonReport(input(true))));
    expect(report.sdkLoads[0].params.find((p: any) => p.name === "currency").value).toBe("USD");
    expect(report.components[0].callbacks.map((c: any) => c.name)).toContain("createOrder");
    expect(report.components[0].config.createOrder).toBe("[function createOrder]");
    expect(report.issues.length).toBeGreaterThan(0);
    expect(report.timeline.length).toBeGreaterThan(5);
  });

  it("flattens serialized markers", () => {
    expect(toPlain({ a: { $t: "undefined" }, b: { $t: "el", desc: "div#x" }, c: [{ $t: "promise" }], d: { $t: "removed", why: "card data" } })).toEqual({
      a: undefined,
      b: "[element div#x]",
      c: ["[promise]"],
      d: "[removed: card data]",
    });
    expect(visibleTarget("#x").exists).toBe(true);
  });
});

describe("embedded frames", () => {
  it("lists the sites the page embeds, related ones first, and whether they are inspected", () => {
    const log = new Log("https://www.shop.example.com/cart");
    log.script("https://www.paypal.com/sdk/js?client-id=test&components=messages");
    (log as any).push({ type: "frame-evidence", sites: [{ site: "https://ads.tracker.net", count: 2 }, { site: "https://payments.shop.example.com", count: 1 }], paypalButtons: 0 });
    const model = log.model();
    expect(model.embeddedFrames).toEqual([
      { site: "https://payments.shop.example.com", count: 1, inspected: false, related: true },
      { site: "https://ads.tracker.net", count: 2, inspected: false, related: false },
    ]);
    expect(model.uncapturedButtons).toBe(0);
  });

  it("counts PayPal button frames that no captured Buttons component accounts for", () => {
    const log = new Log("https://www.shop.example.com/cart");
    log.script("https://www.paypal.com/sdk/js?client-id=test");
    (log as any).push({ type: "frame-evidence", sites: [], paypalButtons: 1 });
    expect(log.model().uncapturedButtons).toBe(1);
    log.component("Buttons", {});
    expect(log.model().uncapturedButtons).toBe(0);
  });
});
