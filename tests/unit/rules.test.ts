import { describe, expect, it } from "vitest";
import { paypalRules } from "../../src/detectors/paypal/rules";
import type { StaticFinding } from "../../src/analysis/static";
import { Log, SDK, fn, healthyLog, visibleTarget } from "./helpers";

const REAL_ID = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

function finding(kinds: string[], extra: Partial<StaticFinding> = {}): StaticFinding {
  return {
    id: "f1",
    detector: "paypal",
    scriptUrl: "https://shop.example.com/app.min.js",
    start: { line: 1, col: 100 },
    end: { line: 1, col: 400 },
    enclosing: "function",
    matches: kinds.map((kind) => ({ kind, label: kind.split(":")[1], line: 1, col: 120 })),
    kinds,
    relevance: "integration",
    code: "/* … */",
    truncated: false,
    parseMode: "module",
    ...extra,
  };
}

describe("rule metadata", () => {
  it("every rule has an id, severity, confidence, description and docs link", () => {
    const ids = new Set<string>();
    for (const rule of paypalRules) {
      expect(rule.id).toMatch(/^[a-z-]+$/);
      expect(ids.has(rule.id)).toBe(false);
      ids.add(rule.id);
      expect(["error", "warning", "info"]).toContain(rule.severity);
      expect(["high", "medium", "low"]).toContain(rule.confidence);
      expect(rule.title.length).toBeGreaterThan(5);
      expect(rule.description.length).toBeGreaterThan(40);
      expect(rule.docs).toMatch(/^https:\/\/developer\.paypal\.com\//);
    }
    expect(paypalRules.length).toBeGreaterThanOrEqual(13);
  });

  it("a healthy integration produces no issues", () => {
    const { log, buttons } = healthyLog();
    log.callback(buttons, "createOrder", { value: "ORDER1", network: [{ url: "https://shop.example.com/api/orders", status: 201 }] });
    log.callback(buttons, "onApprove", { args: [{ orderID: "ORDER1" }], network: [{ url: "https://shop.example.com/api/orders/ORDER1/capture" }] });
    expect(log.lint()).toEqual([]);
  });

  it("nothing is reported when no SDK was detected", () => {
    expect(new Log().lint()).toEqual([]);
  });
});

describe("duplicate-sdk-load", () => {
  it("flags two loads into the same global", () => {
    const { log } = healthyLog();
    log.script(`${SDK}?client-id=${REAL_ID}&currency=USD&components=buttons,messages`, {}, { insertedBy: "dynamic" });
    const [issue] = log.issues("duplicate-sdk-load");
    expect(issue.severity).toBe("warning");
    expect(issue.title).toContain("2 times");
    expect(issue.evidence.filter((e) => e.label.startsWith("Load"))).toHaveLength(2);
  });

  it("escalates to an error when parameters conflict", () => {
    const { log } = healthyLog();
    log.script(`${SDK}?client-id=${REAL_ID}&currency=EUR&components=buttons,messages`);
    const [issue] = log.issues("duplicate-sdk-load");
    expect(issue.severity).toBe("error");
    expect(issue.title).toContain("conflicting parameters");
    expect(issue.evidence.some((e) => e.detail === "currency: USD vs EUR")).toBe(true);
  });

  it("calls out conflicting client IDs", () => {
    const { log } = healthyLog();
    log.script(`${SDK}?client-id=OtherClientId0000000000&currency=USD&components=buttons,messages`);
    expect(log.issues("duplicate-sdk-load")[0].title).toContain("conflicting client IDs");
  });

  it("allows a second copy under its own namespace, and v5 next to v6", () => {
    const { log } = healthyLog();
    log.script(`${SDK}?client-id=${REAL_ID}&currency=EUR`, { "data-namespace": "paypalEU" });
    log.script("https://www.paypal.com/web-sdk/v6/core");
    expect(log.issues("duplicate-sdk-load")).toEqual([]);
  });
});

describe("sandbox-in-production", () => {
  it("flags a sandbox client on a live-looking host", () => {
    const { log } = healthyLog("client-id=test&components=buttons,messages");
    const [issue] = log.issues("sandbox-in-production");
    expect(issue.severity).toBe("error");
    expect(issue.evidence[1].detail).toBe("shop.example.com");
  });

  it("flags sandbox seen only at runtime (real client ID, sandbox iframe)", () => {
    const { log } = healthyLog();
    expect(log.issues("sandbox-in-production")).toEqual([]);
    log.env("sandbox");
    expect(log.issues("sandbox-in-production")).toHaveLength(1);
  });

  it.each(["http://localhost:3000/checkout", "https://staging.shop.example.com/cart", "https://shop-dev.example.com/", "https://acme.ngrok-free.app/", "http://192.168.1.20/"])(
    "stays quiet on %s",
    (pageUrl) => {
      const { log } = healthyLog("client-id=test&components=buttons,messages", pageUrl);
      expect(log.issues("sandbox-in-production")).toEqual([]);
    },
  );
});

describe("debug-in-production / buyer-country-in-production", () => {
  it("flags debug=true on a live host only", () => {
    expect(healthyLog(`client-id=${REAL_ID}&debug=true&components=buttons,messages`).log.issues("debug-in-production")).toHaveLength(1);
    expect(healthyLog(`client-id=${REAL_ID}&debug=false&components=buttons,messages`).log.issues("debug-in-production")).toEqual([]);
    expect(healthyLog(`client-id=${REAL_ID}&debug=true&components=buttons,messages`, "http://localhost:8080/").log.issues("debug-in-production")).toEqual([]);
  });

  it("flags buyer-country outside the sandbox", () => {
    expect(healthyLog(`client-id=${REAL_ID}&buyer-country=DE&components=buttons,messages`).log.issues("buyer-country-in-production")).toHaveLength(1);
    expect(healthyLog("client-id=test&buyer-country=DE&components=buttons,messages", "http://localhost/").log.issues("buyer-country-in-production")).toEqual([]);
  });
});

describe("currency-intent-mismatch", () => {
  const orderPayload = (currency: string, intent = "CAPTURE") => ({ intent, purchase_units: [{ amount: { currency_code: currency, value: "10.00" } }] });

  it("compares the SDK currency with a client-side order", () => {
    const { log, buttons } = healthyLog();
    log.callback(buttons, "createOrder", { actions: [{ path: "order.create", args: [orderPayload("EUR")] }] });
    const [issue] = log.issues("currency-intent-mismatch");
    expect(issue.severity).toBe("error");
    expect(issue.title).toBe("Order currency EUR does not match the SDK's currency USD");
  });

  it("uses the USD default when the URL has no currency", () => {
    const { log, buttons } = healthyLog(`client-id=${REAL_ID}&components=buttons,messages`);
    log.callback(buttons, "createOrder", { actions: [{ path: "order.create", args: [orderPayload("GBP")] }] });
    const [issue] = log.issues("currency-intent-mismatch");
    expect(issue.evidence[0].detail).toContain("default");
  });

  it("compares intent, treating legacy names as equivalent", () => {
    const { log, buttons } = healthyLog(`client-id=${REAL_ID}&currency=USD&intent=capture&components=buttons,messages`);
    log.callback(buttons, "createOrder", { actions: [{ path: "order.create", args: [orderPayload("USD", "AUTHORIZE")] }] });
    expect(log.issues("currency-intent-mismatch")[0].title).toBe("Order intent AUTHORIZE does not match the SDK's intent capture");

    const ok = healthyLog(`client-id=${REAL_ID}&currency=USD&intent=capture&components=buttons,messages`);
    ok.log.callback(ok.buttons, "createOrder", { actions: [{ path: "order.create", args: [orderPayload("USD", "sale")] }] });
    expect(ok.log.issues("currency-intent-mismatch")).toEqual([]);
  });

  it("reads server-side orders from captured response bodies", () => {
    const { log, buttons } = healthyLog();
    log.callback(buttons, "createOrder", {
      network: [{ url: "https://shop.example.com/api/orders", responseBody: JSON.stringify({ id: "O1", ...orderPayload("CAD") }) }],
    });
    expect(log.issues("currency-intent-mismatch")[0].title).toContain("CAD");
  });

  it("is silent when the order matches or cannot be observed", () => {
    const { log, buttons } = healthyLog();
    log.callback(buttons, "createOrder", { actions: [{ path: "order.create", args: [orderPayload("USD")] }] });
    log.callback(buttons, "createOrder", { network: [{ url: "https://shop.example.com/api/orders" }] });
    expect(log.issues("currency-intent-mismatch")).toEqual([]);
  });
});

describe("client-side-order", () => {
  it("flags observed actions.order.create / capture calls", () => {
    const { log, buttons } = healthyLog();
    log.callback(buttons, "createOrder", { actions: [{ path: "order.create", args: [{}] }] });
    log.callback(buttons, "onApprove", { actions: [{ path: "order.capture" }] });
    const [issue] = log.issues("client-side-order");
    expect(issue.severity).toBe("warning");
    expect(issue.confidence).toBe("high");
    expect(issue.title).toContain("created and captured in the browser");
    expect(issue.description).not.toMatch(/are deprecated/);
  });

  it("flags it from callback source before the callback has run", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}`);
    const c = log.component("Buttons", { createOrder: fn("function(e,n){return n.order.create({purchase_units:[]})}"), onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    log.render(c, visibleTarget("#b"));
    const [issue] = log.issues("client-side-order");
    expect(issue.confidence).toBe("medium");
    expect(issue.evidence[0].code).toContain("order.create");
  });

  it("falls back to static findings when nothing else shows it", () => {
    const { log } = healthyLog();
    expect(log.issues("client-side-order", { staticFindings: [finding(["client-order:order.create"])] })).toHaveLength(1);
    // …but not for code inside a wrapper library, and not for unrelated actions.
    expect(log.issues("client-side-order", { staticFindings: [finding(["client-order:order.create"], { library: "react-paypal-js" })] })).toEqual([]);
    expect(log.issues("client-side-order", { staticFindings: [finding(["client-order:order.get"])] })).toEqual([]);
  });

  it("ignores read-only and subscription actions", () => {
    const { log, buttons } = healthyLog();
    log.callback(buttons, "onApprove", { actions: [{ path: "order.get" }, { path: "redirect" }] });
    expect(log.issues("client-side-order")).toEqual([]);
  });
});

describe("deprecated-api", () => {
  it("flags HostedFields as legacy (not 'deprecated')", () => {
    const { log } = healthyLog(`client-id=${REAL_ID}&components=buttons,messages,hosted-fields`);
    const hosted = log.component("HostedFields", { createOrder: fn("()=>1"), onError: fn("()=>{}") });
    log.method(hosted, "render");
    const [issue] = log.issues("deprecated-api").filter((i) => i.title.includes("HostedFields"));
    expect(issue.title).toMatch(/legacy/);
    expect(issue.evidence.some((e) => e.label === "components=hosted-fields in the SDK URL")).toBe(true);
  });

  it("flags onShippingChange", () => {
    const { log } = healthyLog();
    const c = log.component("Buttons", { onShippingChange: fn("()=>{}"), onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    log.render(c, visibleTarget("#other", 9));
    expect(log.issues("deprecated-api")[0].title).toContain("onShippingChange is deprecated");
  });

  it("flags disable-card as info", () => {
    const { log } = healthyLog(`client-id=${REAL_ID}&disable-card=amex&components=buttons,messages`);
    const [issue] = log.issues("deprecated-api");
    expect(issue.severity).toBe("info");
  });

  it("is quiet for current APIs", () => {
    const { log } = healthyLog();
    const c = log.component("Buttons", { onShippingAddressChange: fn("()=>{}"), onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    log.render(c, visibleTarget("#other", 9));
    expect(log.issues("deprecated-api")).toEqual([]);
  });
});

describe("missing-handlers", () => {
  it("warns about a missing onError and notes a missing onCancel", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}`);
    const c = log.component("Buttons", { createOrder: fn("()=>1"), onApprove: fn("()=>1") });
    log.render(c, visibleTarget("#b"));
    const issues = log.issues("missing-handlers");
    expect(issues.map((i) => [i.severity, i.title])).toEqual([
      ["warning", "No onError handler on Buttons #1"],
      ["info", "No onCancel handler on Buttons #1"],
    ]);
  });

  it("checks CardFields for onError and v6 sessions for both", () => {
    const log = new Log();
    log.script("https://www.paypal.com/web-sdk/v6/core");
    const instance = log.component("createInstance", { clientId: REAL_ID }, { generation: "v6" });
    log.component("createPayPalOneTimePaymentSession", { onApprove: fn("()=>{}") }, { generation: "v6", parentId: instance });
    log.component("CardFields", { createOrder: fn("()=>1"), onApprove: fn("()=>1") });
    const titles = log.issues("missing-handlers").map((i) => i.title);
    expect(titles[0]).toContain("createPayPalOneTimePaymentSession #1");
    expect(titles[0]).toContain("CardFields #1");
    expect(titles[1]).toBe("No onCancel handler on createPayPalOneTimePaymentSession #1");
  });

  it("does not expect handlers on Messages or createInstance", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}&components=messages`);
    log.component("Messages", { amount: 10, pageType: "cart" });
    expect(log.issues("missing-handlers")).toEqual([]);
  });
});

describe("component-not-loaded", () => {
  it("flags a component that was used without being listed", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}&components=buttons`);
    const c = log.component("CardFields", { createOrder: fn("()=>1"), onApprove: fn("()=>1"), onError: fn("()=>1") });
    log.method(c, "isEligible");
    const [issue] = log.issues("component-not-loaded");
    expect(issue.title).toBe('paypal.CardFields is used but "card-fields" is not in components=');
  });

  it("flags data-pp-message elements without the messages component", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}`);
    log.dom("message-attr", "div", { "data-pp-message": "", "data-pp-amount": "10" });
    const [issue] = log.issues("component-not-loaded");
    expect(issue.severity).toBe("error");
    expect(issue.title).toContain("data-pp-message");
  });

  it("flags funding-eligibility calls and bundle code that never ran", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}`);
    log.api("getFundingSources", ["paypal"]);
    const issues = log.issues("component-not-loaded", { staticFindings: [finding(["call:Marks"]), finding(["call:Buttons"])] });
    expect(issues.map((i) => i.title)).toEqual([
      'paypal.getFundingSources() is used but "funding-eligibility" is not in components=',
      'Bundle calls .Marks() but "marks" is not in components=',
    ]);
  });

  it("treats buttons as loaded by default and combines several loads", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}`);
    log.script(`${SDK}?client-id=${REAL_ID}&components=messages`, { "data-namespace": "ppMessages" });
    log.component("Buttons", { onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    log.component("Messages", { amount: 1, pageType: "cart" });
    expect(log.issues("component-not-loaded")).toEqual([]);
  });
});

describe("funding-disabled", () => {
  it("reports notable funding sources as info", () => {
    const { log } = healthyLog(`client-id=${REAL_ID}&disable-funding=paylater,venmo,sepa&components=buttons,messages`);
    const [issue] = log.issues("funding-disabled");
    expect(issue.severity).toBe("info");
    expect(issue.title).toBe("disable-funding hides Pay Later, Venmo");
  });

  it("ignores local payment methods", () => {
    expect(healthyLog(`client-id=${REAL_ID}&disable-funding=sepa,giropay&components=buttons,messages`).log.issues("funding-disabled")).toEqual([]);
  });
});

describe("paylater-messaging", () => {
  it("notes when a checkout page has no messaging", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}`);
    const c = log.component("Buttons", { onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    log.render(c, visibleTarget("#b"));
    const [issue] = log.issues("paylater-messaging");
    expect(issue.severity).toBe("info");
    expect(issue.title).toBe("No Pay Later messaging found on this page");
  });

  it("does not suggest messaging when Pay Later is disabled", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}&disable-funding=paylater`);
    log.component("Buttons", { onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    expect(log.issues("paylater-messaging")).toEqual([]);
  });

  it("notes a message without page type or amount", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}&components=buttons,messages`);
    log.component("Messages", { style: { layout: "text" } });
    expect(log.issues("paylater-messaging").map((i) => i.title)).toEqual(["Pay Later message has no page type", "Pay Later message has no amount"]);
  });

  it("accepts page type from the script tag, the config, or the element", () => {
    const viaScript = new Log();
    viaScript.script(`${SDK}?client-id=${REAL_ID}&components=messages`, { "data-page-type": "cart" });
    viaScript.component("Messages", { amount: 10 });
    expect(viaScript.issues("paylater-messaging")).toEqual([]);

    const viaElement = new Log();
    viaElement.script(`${SDK}?client-id=${REAL_ID}&components=messages`);
    viaElement.dom("message-attr", "div", { "data-pp-message": "", "data-pp-amount": "10", "data-pp-pagetype": "cart" });
    expect(viaElement.issues("paylater-messaging")).toEqual([]);
  });

  it("counts the Buttons message option and v6 messages as messaging", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}`);
    log.component("Buttons", { message: { amount: 100 }, onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    expect(log.issues("paylater-messaging")).toEqual([]);
  });
});

describe("standalone-eligibility", () => {
  const standalone = (checkFirst: boolean) => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}&components=buttons,messages`, { "data-page-type": "cart" });
    log.component("Messages", { amount: 1 });
    const c = log.component("Buttons", { fundingSource: "venmo", onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    if (checkFirst) log.method(c, "isEligible", { value: true });
    log.render(c, visibleTarget("#venmo"));
    return log;
  };

  it("flags a standalone button rendered without isEligible()", () => {
    const [issue] = standalone(false).issues("standalone-eligibility");
    expect(issue.title).toBe("Standalone venmo button is rendered without checking isEligible()");
  });

  it("accepts a check before render, and ignores smart-button stacks", () => {
    expect(standalone(true).issues("standalone-eligibility")).toEqual([]);
    expect(healthyLog().log.issues("standalone-eligibility")).toEqual([]);
  });

  it("does not count a check made after render", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}`);
    const c = log.component("Buttons", { fundingSource: "paylater", onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    log.render(c, visibleTarget("#pl"));
    log.method(c, "isEligible", { value: true });
    expect(log.issues("standalone-eligibility")).toHaveLength(1);
  });
});

describe("render-target", () => {
  it("flags a missing container", () => {
    const { log } = healthyLog();
    const c = log.component("Buttons", { onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    log.render(c, { kind: "selector", selector: "#nope", exists: false, matchCount: 0 }, { outcome: "rejected", error: { name: "Error", message: "element #nope does not exist" } });
    const [issue] = log.issues("render-target");
    expect(issue.severity).toBe("error");
    expect(issue.title).toBe("render() container #nope was not found (Buttons #2)");
    expect(issue.evidence.some((e) => e.label === "render() rejected")).toBe(true);
  });

  it("warns when the same container is rendered into repeatedly without close()", () => {
    const { log } = healthyLog();
    for (let i = 0; i < 2; i++) {
      const c = log.component("Buttons", { onError: fn("()=>{}"), onCancel: fn("()=>{}") });
      log.render(c, visibleTarget("#paypal-buttons", 1));
    }
    const [issue] = log.issues("render-target");
    expect(issue.severity).toBe("warning");
    expect(issue.title).toBe("Buttons rendered 3 times into #paypal-buttons without closing the previous instance");
    expect(issue.evidence).toHaveLength(3);
  });

  it("downgrades to info when earlier instances were closed (deliberate re-render)", () => {
    const { log, buttons } = healthyLog();
    log.method(buttons, "close");
    const c = log.component("Buttons", { onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    log.render(c, visibleTarget("#paypal-buttons", 1));
    const [issue] = log.issues("render-target");
    expect(issue.severity).toBe("info");
    expect(issue.title).toContain("previous instances were closed");
  });

  it("does not confuse different components or containers", () => {
    expect(healthyLog().log.issues("render-target")).toEqual([]);
  });
});

describe("hidden-render", () => {
  const hiddenTarget = (selector: string, elementId: number, hiddenReason: string) => ({ ...visibleTarget(selector, elementId), visible: false, hiddenReason });
  const handlers = { onError: fn("()=>{}"), onCancel: fn("()=>{}") };

  it("warns about a hidden container, and no longer reports it as a container problem", () => {
    const { log } = healthyLog();
    log.advance(5000);
    const c = log.component("Buttons", handlers);
    log.render(c, hiddenTarget("#drawer", 7, "ancestor div#drawer has display: none"));
    const [issue] = log.issues("hidden-render");
    expect(issue.severity).toBe("warning");
    expect(issue.title).toBe("render() container #drawer was hidden (Buttons #2)");
    expect(issue.evidence[0].detail).toContain("display: none");
    expect(issue.evidence.map((e) => e.label)).toEqual(['Buttons #2.render("#drawer")', "Rendered anyway"]);
    expect(log.issues("render-target")).toEqual([]);
  });

  it("points to the visible copy of a button mounted once per breakpoint", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}`);
    log.global();
    const phone = log.component("Buttons", handlers);
    log.render(phone, hiddenTarget("#pay-r0", 1, "ancestor div.fresnel-container.fresnel-lessThan-md has display: none"));
    const desktop = log.component("Buttons", handlers);
    log.render(desktop, visibleTarget("#pay-r1", 2));
    const issues = log.issues("hidden-render");
    expect(issues).toHaveLength(1);
    expect(issues[0].title).toBe("Buttons #1 is rendered into a hidden container while Buttons #2 shows the same button");
    const copy = issues[0].evidence.find((e) => e.label === "Visible copy")!;
    expect(copy.detail).toContain('Buttons #2.render("#pay-r1")');
    expect(copy.detail).toContain("later, created by the same line of code");
    expect(issues[0].evidence.some((e) => e.label === "Looks responsive")).toBe(true);
  });

  it("does not take a different button, or a much later one, for the copy", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}`);
    log.global();
    const paylater = log.component("Buttons", { ...handlers, fundingSource: "paylater" });
    log.render(paylater, hiddenTarget("#later", 1, "display: none"));
    const paypal = log.component("Buttons", { ...handlers, fundingSource: "paypal" });
    log.render(paypal, visibleTarget("#now", 2));
    log.advance(3000);
    const late = log.component("Buttons", { ...handlers, fundingSource: "paylater" });
    log.render(late, visibleTarget("#later-2", 3));
    const [issue] = log.issues("hidden-render");
    expect(issue.title).toBe("render() container #later was hidden (Buttons #1)");
    expect(issue.evidence.some((e) => e.label === "Visible copy" || e.label === "Looks responsive")).toBe(false);
  });

  it("says nothing about visible or missing containers", () => {
    const { log } = healthyLog();
    const c = log.component("Buttons", handlers);
    log.render(c, { kind: "selector", selector: "#nope", exists: false, matchCount: 0 }, { outcome: "rejected", error: { name: "Error", message: "nope" } });
    expect(log.issues("hidden-render")).toEqual([]);
  });
});

describe("commit-mismatch", () => {
  it("flags commit=true with a CONTINUE order", () => {
    const { log, buttons } = healthyLog();
    log.callback(buttons, "createOrder", { actions: [{ path: "order.create", args: [{ application_context: { user_action: "CONTINUE" } }] }] });
    const [issue] = log.issues("commit-mismatch");
    expect(issue.title).toBe("SDK commit=true but the order uses user_action CONTINUE");
    expect(issue.evidence[0].detail).toContain("default");
  });

  it("flags commit=false with a PAY_NOW order (new experience_context location)", () => {
    const { log, buttons } = healthyLog(`client-id=${REAL_ID}&commit=false&components=buttons,messages`);
    log.callback(buttons, "createOrder", {
      actions: [{ path: "order.create", args: [{ payment_source: { paypal: { experience_context: { user_action: "PAY_NOW" } } } }] }],
    });
    expect(log.issues("commit-mismatch")[0].title).toBe("SDK commit=false but the order uses user_action PAY_NOW");
  });

  it("notes an onApprove that does not capture under commit=true", () => {
    const { log, buttons } = healthyLog();
    log.callback(buttons, "onApprove", { args: [{ orderID: "O1" }], actions: [{ path: "redirect" }] });
    const [issue] = log.issues("commit-mismatch");
    expect(issue.severity).toBe("info");
    expect(issue.evidence[1].detail).toContain("review page");
  });

  it("is quiet when the flow is consistent", () => {
    const captured = healthyLog();
    captured.log.callback(captured.buttons, "onApprove", { network: [{ url: "https://shop.example.com/capture" }] });
    expect(captured.log.issues("commit-mismatch")).toEqual([]);

    const review = healthyLog(`client-id=${REAL_ID}&commit=false&components=buttons,messages`);
    review.log.callback(review.buttons, "onApprove", { actions: [{ path: "redirect" }] });
    expect(review.log.issues("commit-mismatch")).toEqual([]);
  });
});

describe("callback-errors", () => {
  it("reports a callback that threw or rejected", () => {
    const { log, buttons } = healthyLog();
    log.callback(buttons, "createOrder", { outcome: "rejected", error: { name: "TypeError", message: "Failed to fetch" } });
    const [issue] = log.issues("callback-errors");
    expect(issue.severity).toBe("error");
    expect(issue.title).toBe("createOrder returned a promise that rejected (Buttons #1)");
    expect(issue.evidence[0].detail).toBe("TypeError: Failed to fetch");
  });

  it("reports a callback that never settles, but only after a while", () => {
    const { log, buttons } = healthyLog();
    log.callback(buttons, "createOrder", { outcome: null });
    expect(log.issues("callback-errors", { now: log.now + 5_000 })).toEqual([]);
    const [issue] = log.issues("callback-errors", { now: log.now + 45_000 });
    expect(issue.severity).toBe("warning");
    expect(issue.title).toBe("createOrder never finished (Buttons #1)");
  });

  it("reports failed requests made inside callbacks", () => {
    const { log, buttons } = healthyLog();
    log.callback(buttons, "createOrder", { value: "O1", network: [{ url: "https://shop.example.com/api/orders", status: 500 }] });
    const [issue] = log.issues("callback-errors");
    expect(issue.severity).toBe("warning");
    expect(issue.evidence[0].detail).toBe("HTTP 500 — during createOrder");
  });

  it("reports SDK load failures, render rejections and factory errors", () => {
    const log = new Log();
    log.script(`${SDK}?client-id=${REAL_ID}`, {}, { ok: false });
    const c = log.component("Buttons", { onError: fn("()=>{}"), onCancel: fn("()=>{}") });
    log.method(c, "render", { target: visibleTarget("#b"), outcome: "rejected", error: { name: "Error", message: "zoid destroyed" } });
    log.raw({ type: "component-method-result", callId: 0, componentId: c, method: "(create)", outcome: "threw", error: { name: "Error", message: "Invalid style" }, durationMs: 0 } as any);
    const titles = log.issues("callback-errors").map((i) => i.title);
    expect(titles).toEqual(expect.arrayContaining(["PayPal SDK script failed to load", "paypal.Buttons() threw", "Buttons #1.render() rejected"]));
  });
});

describe("lint engine", () => {
  it("sorts errors first and survives a rule that throws", async () => {
    const { log, buttons } = healthyLog("client-id=test&currency=USD&components=buttons,messages&disable-funding=venmo");
    log.callback(buttons, "createOrder", { outcome: "threw", error: { name: "Error", message: "x" } });
    const issues = log.lint();
    const order = issues.map((i) => i.severity);
    expect(order).toEqual([...order].sort((a, b) => ["error", "warning", "info"].indexOf(a) - ["error", "warning", "info"].indexOf(b)));
    expect(order[0]).toBe("error");

    const broken = { ...paypalRules[0], id: "broken", check: () => { throw new Error("rule bug"); } };
    paypalRules.push(broken);
    try {
      expect(() => log.lint()).not.toThrow();
      expect(log.lint().length).toBe(issues.length);
    } finally {
      paypalRules.pop();
    }
  });
});
