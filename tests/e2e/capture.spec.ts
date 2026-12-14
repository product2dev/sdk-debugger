import { test, expect, type Page } from "@playwright/test";
import { launch, openInspected, openPanel, waitForPanel, type Harness, type PanelData } from "./helpers";
import { scenarios } from "./scenarios";
import type { ComponentModel } from "../../src/analysis/model";

/** What the inspector captures for each fixture, read back through the panel. */

let h: Harness;
test.beforeAll(async () => {
  h = await launch({ extension: true });
});
test.afterAll(async () => {
  await h.close();
});

async function inspect(fixture: string, ready: (d: PanelData) => boolean): Promise<{ page: Page; panel: Page; data: PanelData }> {
  const { page, tabId } = await openInspected(h, fixture);
  await scenarios[fixture](page);
  // The panel is opened only now: everything it shows was buffered while it was closed.
  const panel = await openPanel(h, tabId);
  const data = await waitForPanel(panel, (d) => d.staticResult !== null && ready(d), `panel data for ${fixture}`);
  return { page, panel, data };
}

const byApi = (d: PanelData, api: string): ComponentModel[] => d.model.components.filter((c) => c.api === api);
const rules = (d: PanelData, severity?: string) => d.issues.filter((i) => !severity || i.severity === severity).map((i) => i.ruleId);
const pathOf = (url: string) => new URL(url).pathname;

/** The text of the minified bundle starting at a stack-trace column. */
async function bundleAt(page: Page, url: string, col: number, length = 12): Promise<string> {
  const text = await page.evaluate(async (u) => (await fetch(u)).text(), url);
  return text.slice(col - 1, col - 1 + length);
}

test("v5 Buttons with server-side create and capture", async () => {
  const { page, panel, data } = await inspect("v5-server", (d) => byApi(d, "Buttons")[0]?.invocations.length >= 2);

  // SDK load
  expect(data.model.loads).toHaveLength(1);
  const [load] = data.model.loads;
  expect(load.insertedBy).toBe("parser");
  expect(load.loaded).toBe(true);
  expect(load.parsed.params).toEqual({ "client-id": "test", currency: "USD", intent: "capture", components: "buttons", "enable-funding": "venmo" });
  expect(load.attrs["data-page-type"]).toBe("checkout");
  expect(data.model.env).toBe("sandbox");
  expect(data.model.globals[0]).toMatchObject({ namespace: "paypal", generation: "v5", version: "5.0.999-mock" });

  // Component, config and callback sources
  const [buttons] = byApi(data, "Buttons");
  expect(byApi(data, "Buttons")).toHaveLength(1);
  expect((buttons.config as any).style).toEqual({ layout: "vertical", color: "gold", shape: "rect", label: "paypal" });
  expect(buttons.callbacks.map((c) => c.name)).toEqual(["createOrder", "onApprove", "onCancel", "onError"]);
  const source = (name: string) => buttons.callbacks.find((c) => c.name === name)!.source;
  expect(source("createOrder")).toContain('"/api/orders"');
  expect(source("onApprove")).toContain('"/capture"');
  expect(source("onCancel")).toContain("buyer cancelled order");
  expect(buttons.callbacks.every((c) => !c.looksLikeProxy)).toBe(true);

  // Call site: exact bundle position of the `paypal.Buttons(` call
  expect(buttons.callSite!.url).toBe(`${h.baseUrl}/v5-server/app.min.js`);
  expect(buttons.callSite!.line).toBe(1);
  expect(await bundleAt(page, buttons.callSite!.url, buttons.callSite!.col, 8)).toBe("Buttons(");

  // Render target
  const [render] = buttons.methods.filter((m) => m.method === "render");
  expect(render.target).toMatchObject({ kind: "selector", selector: "#paypal-button-container", exists: true, visible: true, matchCount: 1 });
  expect(render.outcome).toBe("resolved");
  expect(await bundleAt(page, render.stack[0].url, render.stack[0].col, 7)).toBe("render(");
  // The mock SDK calls isEligible() itself inside render(); that is not the merchant's call.
  expect(buttons.methods.map((m) => m.method)).toEqual(["render"]);

  // Callback invocations with attributed requests
  const [create, approve] = buttons.invocations;
  expect(create).toMatchObject({ name: "createOrder", outcome: "resolved", wasAsync: true });
  expect(create.value).toMatch(/^FIXTURE-ORDER-\d+$/);
  expect(create.args[0]).toEqual({ paymentSource: "paypal" });
  expect(create.network).toHaveLength(1);
  expect(create.network[0]).toMatchObject({ api: "fetch", method: "POST", status: 201, attribution: "sync", finished: true });
  expect(pathOf(create.network[0].url)).toBe("/api/orders");
  expect(create.network[0].requestBody).toBeUndefined(); // bodies are off by default
  expect(approve).toMatchObject({ name: "onApprove", outcome: "resolved" });
  expect((approve.args[0] as any).orderID).toBe(create.value);
  expect(pathOf(approve.network[0].url)).toBe(`/api/orders/${create.value}/capture`);
  expect(approve.network[0].status).toBe(200);

  // Redaction is on by default
  expect((approve.args[0] as any).payerID).toBe("[redacted]");
  expect((approve.args[0] as any).facilitatorAccessToken).toMatch(/^\[redacted \d+ chars\]$/);

  // Static analysis, source map, and the runtime ↔ static link
  // One finding for the code that creates the buttons; the rest are the functions that made the
  // callbacks' API requests (postJson, createOrderOnServer, captureOrderOnServer).
  const all = data.staticResult!.findings;
  const findings = all.filter((f) => f.runtimeComponentUids?.length);
  expect(findings).toHaveLength(1);
  const requestCode = all.filter((f) => f.requestCallbacks?.length);
  expect(requestCode).toHaveLength(3);
  expect(requestCode.map((f) => f.original!.snippet!.lines[0]).sort()).toEqual(["async function captureOrderOnServer(data) {", "async function createOrderOnServer() {", "async function postJson(url, body) {"]);
  expect(requestCode.find((f) => f.code.includes("fetch("))!.requestCallbacks!.sort()).toEqual(["createOrder", "onApprove"]);
  expect(findings[0].kinds).toEqual(expect.arrayContaining(["call:Buttons", "prop:createOrder", "prop:onApprove"]));
  expect(findings[0].original!.source).toBe("src/v5-server/app.js");
  expect(findings[0].original!.snippet!.lines.join("\n")).toContain("function initPayPalCheckout()");
  expect(findings[0].runtimeComponentUids).toEqual([buttons.uid]);
  const link = data.staticResult!.links[buttons.uid];
  expect(link.findingId).toBe(findings[0].id);
  expect(link.original).toMatchObject({ source: "src/v5-server/app.js", name: "Buttons" });
  expect(link.original!.snippet!.lines[link.original!.line - link.original!.snippet!.startLine]).toContain("paypal.Buttons({");
  expect(data.staticResult!.scripts.find((s) => s.url.endsWith("app.min.js"))).toMatchObject({ status: "analyzed", map: "mapped" });

  // A clean integration: nothing above "info"
  expect(rules(data, "error")).toEqual([]);
  expect(rules(data, "warning")).toEqual([]);

  // Panel UI
  await expect(panel.getByTestId("fact-framework")).toContainText("Vanilla JavaScript");
  await expect(panel.getByTestId("fact-integration")).toContainText("Direct SDK calls");
  await expect(panel.getByTestId("fact-order-creation")).toContainText("On the merchant's server (POST /api/orders)");
  await expect(panel.getByTestId("fact-after-approval")).toContainText("POST /api/orders/{orderID}/capture");
  await panel.getByTestId("tabbtn-components").click();
  await expect(panel.getByTestId("component-card")).toHaveCount(1);
  await expect(panel.getByTestId("call-site")).toContainText("/v5-server/app.min.js:1:");
  await expect(panel.getByTestId("original-call-site")).toContainText("src/v5-server/app.js:36");
  await expect(panel.getByTestId("render-target")).toContainText("#paypal-button-container");
  await expect(panel.getByTestId("render-target")).toContainText("found, visible");
  // The one-line minified callback is pretty-printed over several lines.
  const createSource = panel.getByTestId("callback").first().getByTestId("callback-source");
  await expect(createSource).toHaveAttribute("data-ready", "true");
  const pretty = await createSource.locator("code").innerText();
  expect(pretty.split("\n").length).toBeGreaterThan(3);
  expect(pretty).toContain("await");

  // Jump from the component to its code, which shows the original source
  await panel.getByTestId("to-code").click();
  await expect(panel.getByTestId("finding-card")).toHaveCount(4);
  // The code that was seen creating the component leads the tab, with the callbacks it passed.
  await expect(panel.getByTestId("group-ran")).toBeVisible();
  await expect(panel.getByTestId("finding-card").getByTestId("to-component")).toHaveCount(1);
  await expect(panel.getByTestId("finding-card").getByTestId("code-callbacks")).toHaveCount(1);
  // Callbacks are marked in the code, and hovering a name shows the value recorded at runtime.
  const code = panel.getByTestId("finding-card").first().getByTestId("finding-code");
  await expect(code.getByTestId("callback-legend")).toContainText("createOrder");
  await expect(code.getByTestId("callback-band").first()).toBeAttached();
  await code.locator(".ann-callback", { hasText: "createOrder" }).first().hover();
  await expect(code.getByTestId("value-tip")).toContainText("callback passed to Buttons #1");
  await code.locator(".ann-target").first().hover();
  await expect(code.getByTestId("value-tip")).toContainText("#paypal-button-container");
  await expect(panel.getByTestId("finding-card").getByTestId("code-callback")).toHaveCount(4);
  // The match pills jump to where that name is in the code.
  await panel.getByTestId("match-chip").filter({ hasText: "onApprove" }).click();
  await expect(code.getByTestId("flash-band")).toHaveAttribute("data-line", "4");
  await panel.getByTestId("match-chip").filter({ hasText: ".Buttons()" }).click();
  await expect(code.getByTestId("flash-band")).toHaveAttribute("data-line", "1");
  await expect(panel.getByTestId("finding-original").first()).toContainText("src/v5-server/app.js:35");
  await expect(panel.getByTestId("finding-code").first()).toContainText("createOrder: createOrderOnServer");
  await expect(panel.getByTestId("to-component")).toContainText("Buttons #1");
});

test("v5 with client-side order creation is flagged", async () => {
  const { data, panel } = await inspect("v5-client-order", (d) => byApi(d, "Buttons")[0]?.invocations.length >= 2);
  const [buttons] = byApi(data, "Buttons");
  const [create, approve] = buttons.invocations;

  expect(create.actionCalls).toHaveLength(1);
  expect(create.actionCalls[0].path).toBe("order.create");
  expect(create.actionCalls[0].args[0]).toMatchObject({
    intent: "CAPTURE",
    purchase_units: [{ amount: { currency_code: "EUR", value: "24.00" } }],
    application_context: { user_action: "CONTINUE" },
  });
  expect(create.value).toBe("MOCK-ORDER-1");
  expect(create.network).toEqual([]);
  expect(approve.actionCalls.map((a) => a.path)).toEqual(["order.capture"]);
  expect(buttons.callbacks.find((c) => c.name === "createOrder")!.source).toContain(".order.create(");

  expect(rules(data)).toEqual(expect.arrayContaining(["client-side-order", "currency-intent-mismatch", "missing-handlers", "commit-mismatch"]));
  const clientSide = data.issues.find((i) => i.ruleId === "client-side-order")!;
  expect(clientSide.title).toBe("Order is created and captured in the browser (Buttons #1)");
  expect(clientSide.confidence).toBe("high");
  expect(data.issues.find((i) => i.ruleId === "currency-intent-mismatch")!.title).toBe("Order currency EUR does not match the SDK's currency USD");

  // No source map for this bundle: static finding exists, without an original location.
  const [finding] = data.staticResult!.findings;
  expect(finding.kinds).toEqual(expect.arrayContaining(["client-order:order.create", "client-order:order.capture"]));
  expect(finding.original).toBeUndefined();
  expect(data.staticResult!.scripts.find((s) => s.url.endsWith("app.min.js"))!.map).toBe("no-comment");

  await panel.getByTestId("tabbtn-issues").click();
  await expect(panel.locator('[data-testid="issue"][data-rule="client-side-order"]')).toBeVisible();
  await expect(panel.locator('[data-testid="issue"][data-rule="currency-intent-mismatch"]')).toHaveAttribute("data-severity", "error");
  await expect(panel.getByTestId("summary-text")).toHaveCount(0);
  await panel.getByTestId("tabbtn-summary").click();
  await expect(panel.getByTestId("fact-order-creation")).toContainText("In the browser, with actions.order.create()");
});

test("v5 CardFields and Messages", async () => {
  const { data } = await inspect("v5-cardfields-messages", (d) => byApi(d, "CardFields")[0]?.invocations.some((i) => i.name === "onApprove"));

  expect(data.model.loads[0].parsed.components).toEqual(["buttons", "card-fields", "messages"]);
  expect(data.model.components.map((c) => c.api)).toEqual(["Messages", "Buttons", "CardFields"]);

  const [messages] = byApi(data, "Messages");
  expect(messages.config).toEqual({ amount: 120, pageType: "checkout", style: { layout: "text", logo: { type: "inline" } } });
  expect(messages.methods[0].target).toMatchObject({ selector: "#pp-message", exists: true });

  const [card] = byApi(data, "CardFields");
  expect(card.callbacks.map((c) => c.name)).toEqual(["createOrder", "onApprove", "onError", "inputEvents.onChange"]);
  expect(card.callbacks.find((c) => c.name === "inputEvents.onChange")!.source).toContain("card-submit");
  const fieldRenders = card.methods.filter((m) => m.method.endsWith(".render"));
  expect(fieldRenders.map((m) => [m.method, m.target!.selector, m.target!.exists])).toEqual([
    ["NameField.render", "#card-name", true],
    ["NumberField.render", "#card-number", true],
    ["ExpiryField.render", "#card-expiry", true],
    ["CVVField.render", "#card-cvv", true],
  ]);
  expect(card.methods.find((m) => m.method === "isEligible")!.value).toBe(true);
  expect(card.methods.find((m) => m.method === "submit")!.outcome).toBe("resolved");
  expect(card.invocations.filter((i) => i.name === "inputEvents.onChange")).toHaveLength(4);
  const cardCreate = card.invocations.find((i) => i.name === "createOrder")!;
  expect(pathOf(cardCreate.network[0].url)).toBe("/api/orders");

  // The same createOrder function is shared by Buttons and CardFields; each call is attributed to
  // the component that made it.
  const [buttons] = byApi(data, "Buttons");
  expect(buttons.invocations.map((i) => i.name)).toEqual(["createOrder", "onApprove"]);
  expect(buttons.invocations[0].value).not.toBe(cardCreate.value);

  // The data-pp-message element declared in HTML is picked up too.
  expect(data.model.domElements).toHaveLength(1);
  expect(data.model.domElements[0]).toMatchObject({ kind: "message-attr", attrs: { "data-pp-amount": "120.00" } });

  // Inline (data URL) source map
  expect(data.staticResult!.scripts.find((s) => s.url.endsWith("app.min.js"))!.map).toBe("mapped");
  expect(data.staticResult!.links[card.uid].original).toMatchObject({ source: "src/v5-cardfields-messages/app.js", name: "CardFields" });

  expect(rules(data, "error")).toEqual([]);
  expect(rules(data, "warning")).toEqual([]);
});

test("v5 custom data-namespace", async () => {
  const { page, data, panel } = await inspect("v5-namespace", (d) => byApi(d, "Buttons")[0]?.invocations.length >= 2);

  const [load] = data.model.loads;
  expect(load.parsed.namespace).toBe("acme-pay");
  expect(load.attrs).toMatchObject({ "data-namespace": "acme-pay", "data-partner-attribution-id": "ACME_Cart_PPCP" });
  expect(data.model.globals[0].namespace).toBe("acme-pay");

  const [buttons] = byApi(data, "Buttons");
  expect(buttons.namespace).toBe("acme-pay");
  expect((buttons.config as any).fundingSource).toBe("paylater");
  expect(buttons.callbacks.map((c) => c.name)).toEqual(["createOrder", "onApprove", "onShippingChange", "onError"]);

  // XMLHttpRequest calls are attributed like fetch.
  expect(buttons.invocations[0].network[0]).toMatchObject({ api: "xhr", method: "POST", status: 201, attribution: "sync" });
  expect(buttons.invocations[1].network[0]).toMatchObject({ api: "xhr", status: 200 });

  expect(data.model.apiCalls.map((a) => [a.name, a.result])).toEqual([["getFundingSources", ["paypal", "paylater", "card"]]]);

  expect(rules(data)).toEqual(expect.arrayContaining(["standalone-eligibility", "deprecated-api", "funding-disabled"]));
  expect(data.issues.find((i) => i.ruleId === "standalone-eligibility")!.title).toBe("Standalone paylater button is rendered without checking isEligible()");
  expect(data.issues.find((i) => i.ruleId === "funding-disabled")!.title).toBe("disable-funding hides Venmo, debit / credit card");

  // The default global is still absent as far as the page can tell.
  expect(await page.evaluate(() => (window as any).paypal)).toBeUndefined();

  await panel.getByTestId("tabbtn-sdk").click();
  const table = panel.getByTestId("param-table");
  await expect(table.locator('tr[data-param="data-namespace"]')).toContainText("acme-pay");
  await expect(table.locator('tr[data-param="disable-funding"]')).toContainText("Hides: venmo, card.");
  await expect(table.locator('tr[data-param="client-id"]')).toContainText("shared sandbox");
});

test("react-paypal-js", async () => {
  const { data, panel } = await inspect("react", (d) => byApi(d, "Buttons")[0]?.invocations.some((i) => i.name === "onApprove"));

  const [load] = data.model.loads;
  expect(load.insertedBy).toBe("dynamic");
  expect(load.parsed.wrapper).toBe("react-paypal-js");
  expect(load.parsed.params).toMatchObject({ "client-id": "test", currency: "USD", intent: "capture", components: "buttons" });
  expect(load.attrs["data-sdk-integration-source"]).toBe("react-paypal-js");

  const [buttons] = byApi(data, "Buttons");
  expect((buttons.config as any).style).toEqual({ layout: "horizontal", color: "blue" });
  // react-paypal-js hands the SDK forwarding functions, and the inspector says so.
  expect(buttons.callbacks.filter((c) => /^(createOrder|onApprove|onError)$/.test(c.name)).every((c) => c.looksLikeProxy)).toBe(true);
  // It checks eligibility before rendering, into an element rather than a selector.
  expect(buttons.methods.slice(0, 2).map((m) => m.method)).toEqual(["isEligible", "render"]);
  expect(buttons.methods[1].target).toMatchObject({ kind: "element", exists: true, visible: true });
  expect(buttons.methods[1].target!.selector).toContain("div#root");

  // Requests are still attributed through the wrapper.
  const create = buttons.invocations.find((i) => i.name === "createOrder")!;
  expect(create.outcome).toBe("resolved");
  expect(pathOf(create.network[0].url)).toBe("/api/orders");
  expect(pathOf(buttons.invocations.find((i) => i.name === "onApprove")!.network[0].url)).toMatch(/^\/api\/orders\/FIXTURE-ORDER-\d+\/capture$/);

  // Static analysis separates the merchant's component from the library, using the source map.
  const findings = data.staticResult!.findings;
  const merchant = findings.filter((f) => !f.library);
  expect(merchant.length).toBeGreaterThan(0);
  expect(merchant.every((f) => f.original!.source === "src/react/app.jsx")).toBe(true);
  const checkout = merchant.find((f) => f.kinds.includes("prop:createOrder"))!;
  expect(checkout.original!.snippet!.lines.join("\n")).toContain("async function createOrder()");
  expect(findings.filter((f) => f.library === "react-paypal-js").length).toBeGreaterThan(0);

  // The component's own call site is inside the library, and maps there.
  expect(data.staticResult!.links[buttons.uid].original!.source).toContain("node_modules/@paypal/react-paypal-js");

  await expect(panel.getByTestId("summary-text")).toContainText("loaded through the react-paypal-js library");
  await expect(panel.getByTestId("fact-integration")).toContainText("PayPal's react-paypal-js library");
  await expect(panel.getByTestId("fact-framework")).toContainText("React");
  await panel.getByTestId("tabbtn-components").click();
  await expect(panel.getByTestId("proxy-hint").first()).toContainText("forwarding function");
  await panel.getByTestId("proxy-source-link").first().click();
  await expect(panel.getByTestId("finding-card").first().getByTestId("finding-code")).toContainText("/api/orders");
});

test("v6 createInstance and one-time payment session", async () => {
  const { page, data, panel } = await inspect("v6-onetime", (d) => d.model.components.some((c) => c.invocations.some((i) => i.name === "onApprove")));

  const [load] = data.model.loads;
  expect(load.parsed.generation).toBe("v6");
  expect(load.parsed.env).toBe("sandbox");
  expect(load.async).toBe(true);
  expect(data.model.generations).toEqual(["v6"]);
  expect(data.model.globals[0]).toMatchObject({ namespace: "paypal", generation: "v6", version: "6.0.999-mock" });

  const [instance] = byApi(data, "createInstance");
  expect(instance.config).toMatchObject({ components: ["paypal-payments"], pageType: "checkout" });
  // The client token is public (like the client ID) and shown in full.
  expect((instance.config as any).clientToken).toContain("PLACEHOLDER-CLIENT-TOKEN");
  expect(instance.methods.map((m) => m.method)).toEqual(["createInstance", "findEligibleMethods", "eligibility.isEligible", "eligibility.isEligible", "eligibility.getDetails"]);
  expect(instance.methods.filter((m) => m.method === "eligibility.isEligible").map((m) => m.args[0])).toEqual(["paypal", "paylater"]);
  // The client-token request that preceded createInstance() is attached to it.
  expect(instance.network.map((n) => pathOf(n.url))).toEqual(["/api/client-token"]);
  expect(instance.network[0].attribution).toBe("adopted");

  const [session] = byApi(data, "createPayPalOneTimePaymentSession");
  expect(session.parentUid).toBe(instance.uid);
  expect(session.callbacks.map((c) => c.name)).toEqual(["onApprove", "onCancel", "onError"]);
  expect(session.callbacks[0].source).toContain("/capture");
  const start = session.methods.find((m) => m.method === "start")!;
  expect(start.args[0]).toEqual({ presentationMode: "auto" });
  expect(start.outcome).toBe("resolved");

  // The order promise passed to start(), and the request behind it
  const orderPromise = session.invocations.find((i) => i.name === "start() order promise")!;
  expect(orderPromise.outcome).toBe("resolved");
  expect((orderPromise.value as any).orderId).toMatch(/^FIXTURE-ORDER-\d+$/);
  expect(session.network.map((n) => `${n.method} ${pathOf(n.url)}`)).toEqual(["POST /api/orders"]);
  const approve = session.invocations.find((i) => i.name === "onApprove")!;
  expect((approve.args[0] as any).orderId).toBe((orderPromise.value as any).orderId);
  expect(pathOf(approve.network[0].url)).toBe(`/api/orders/${(orderPromise.value as any).orderId}/capture`);

  // Web components in the page
  expect(data.model.domElements.map((d) => d.tag).sort()).toEqual(["paypal-button", "paypal-pay-later-button"]);

  expect(rules(data, "error")).toEqual([]);
  expect(rules(data, "warning")).toEqual([]);
  const kinds = data.staticResult!.findings.flatMap((f) => f.kinds);
  expect(kinds).toEqual(expect.arrayContaining(["call:createInstance", "call:createPayPalOneTimePaymentSession", "prop:onApprove"]));

  // The v6 core complains if its global already exists; the inspector must not cause that.
  expect(await page.evaluate(() => (window as any).__mockPayPalSDK.warnings)).toEqual([]);

  await expect(panel.getByTestId("summary-text")).toContainText("PayPal Web SDK v6");
  await expect(panel.getByTestId("fact-instance")).toContainText("With a client token and the paypal-payments component");
  await expect(panel.getByTestId("fact-order-creation")).toContainText("On the merchant's server (POST /api/orders)");
});

test("duplicate SDK loads are flagged", async () => {
  const { data, panel } = await inspect("duplicate-sdk", (d) => byApi(d, "Buttons")[0]?.invocations.length >= 2);

  expect(data.model.loads.map((l) => [l.insertedBy, l.parsed.params.currency, l.loaded])).toEqual([
    ["parser", "USD", true],
    ["dynamic", "EUR", true],
  ]);
  const issue = data.issues.find((i) => i.ruleId === "duplicate-sdk-load")!;
  expect(issue.severity).toBe("error");
  expect(issue.title).toBe("PayPal SDK is loaded 2 times with conflicting parameters");
  expect(issue.evidence.map((e) => e.detail)).toEqual(expect.arrayContaining(["currency: USD vs EUR", "debug: (not set) vs true"]));

  // The second load deletes and re-creates window.paypal; components made afterwards are still captured.
  const [buttons] = byApi(data, "Buttons");
  expect(buttons.callbacks.map((c) => c.name)).toEqual(["createOrder", "onApprove", "onError", "onCancel"]);
  expect(buttons.invocations.map((i) => [i.name, i.outcome])).toEqual([
    ["createOrder", "resolved"],
    ["onApprove", "returned"],
  ]);
  expect(data.staticResult!.findings.some((f) => f.code.includes("paypal.com/sdk/js"))).toBe(true);

  await panel.getByTestId("tabbtn-sdk").click();
  await expect(panel.getByTestId("sdk-load")).toHaveCount(2);
  await expect(panel.getByTestId("issue-pill")).toBeVisible();
});

test("an SDK requested long after the page painted is flagged, with who added it and where the time went", async () => {
  const { page, panel, data } = await inspect("late-sdk", (d) => d.model.timeToButton !== undefined);

  // The page's own milestones are on record, in order, before the SDK was asked for.
  const { page: timings, startT, loads, timeToButton } = data.model;
  expect(timings.responseStartT! - startT).toBeGreaterThan(0);
  expect(timings.domContentLoadedT!).toBeGreaterThanOrEqual(timings.responseStartT!);
  expect(timings.firstContentfulPaintT! - startT).toBeLessThan(2000);
  const [load] = loads;
  expect(load.insertedBy).toBe("dynamic");
  expect(load.t - startT).toBeGreaterThanOrEqual(2600);
  expect(load.softNavigation).toBe(false);

  // Who added the script: the page's loader function, found from the call stack.
  expect(load.stack![0].url).toMatch(/late-sdk\/app\.min\.js$/);
  // The frame points at the assignment in `script.src="https://…"`.
  expect(await bundleAt(page, load.stack![0].url, load.stack![0].col - 4, 5)).toBe('.src=');

  // Where the time went: nearly all of it before the SDK was requested.
  const phases = Object.fromEntries(timeToButton!.phases.map((p) => [p.id, p.ms]));
  expect(phases["before-request"]).toBeGreaterThanOrEqual(2600);
  expect(phases["before-request"] / timeToButton!.totalMs).toBeGreaterThan(0.8);
  expect(timeToButton!.phases.reduce((sum, p) => sum + p.ms, 0)).toBe(timeToButton!.totalMs);

  const issue = data.issues.find((i) => i.ruleId === "late-sdk-load")!;
  expect(issue.title).toMatch(/^PayPal SDK is requested 2\.\d s into the page load$/);
  expect(issue.evidence.map((e) => e.label)).toEqual(["SDK script added", "Added by", "Time to first button"]);
  expect(issue.evidence[0].detail).toContain("after its first contentful paint");

  await expect(panel.getByTestId("time-to-button")).toBeVisible();
  await expect(panel.getByTestId("ttb-before-request")).toContainText("Before the SDK was requested");
  await panel.getByTestId("tabbtn-timeline").click();
  await expect(panel.locator('table.timeline tr[data-kind="page"]', { hasText: "First contentful paint" })).toHaveCount(1);
  await panel.getByTestId("tabbtn-sdk").click();
  await expect(panel.getByTestId("added-by")).toContainText("late-sdk/app.min.js");
});

test("a button rendered after switching payment method is captured, and not reported as missed", async () => {
  const { page, tabId } = await openInspected(h, "payment-switch");
  await scenarios["payment-switch"](page);
  // The page is looked over for PayPal's button frames every three seconds.
  await page.waitForTimeout(3500);
  const panel = await openPanel(h, tabId);
  const data = await waitForPanel(panel, (d) => byApi(d, "Buttons")[0]?.invocations.length >= 2);

  // Card fields first; choosing PayPal loads the SDK again into the same namespace.
  expect(data.model.loads).toHaveLength(2);
  expect(data.model.components.map((c) => [c.api, c.namespace])).toEqual([
    ["CardFields", "acmePaymentsPayPalSDK"],
    ["Buttons", "acmePaymentsPayPalSDK"],
  ]);
  const [buttons] = byApi(data, "Buttons");
  expect(buttons.methods.map((m) => [m.method, m.outcome])).toEqual([
    ["isEligible", "returned"],
    ["render", "resolved"],
  ]);
  expect(buttons.invocations.map((i) => i.name)).toEqual(["createOrder", "onApprove"]);
  // One button is several iframes in one container: it is one button, and it was captured.
  expect(await page.locator("#paypal-button-container .paypal-buttons iframe").count()).toBeGreaterThan(1);
  expect(data.model.uncapturedButtons).toBe(0);
  await panel.getByTestId("tabbtn-components").click();
  await expect(panel.getByTestId("uncaptured-buttons")).toHaveCount(0);
});

test("SPA re-renders, hidden and missing containers", async () => {
  const { data } = await inspect("spa-rerender", (d) => byApi(d, "Buttons").length >= 5 && byApi(d, "Buttons").some((b) => b.invocations.length >= 2));
  const buttons = byApi(data, "Buttons");
  expect(buttons).toHaveLength(5);
  // Every instance was created by the same line of code.
  expect(new Set(buttons.map((b) => `${b.callSite!.line}:${b.callSite!.col}`)).size).toBe(1);

  const renderIssues = data.issues.filter((i) => i.ruleId === "render-target");
  expect(renderIssues.map((i) => [i.severity, i.title])).toEqual(
    expect.arrayContaining([
      ["error", "render() container #does-not-exist was not found (Buttons #3)"],
      ["warning", "Buttons rendered 3 times into #paypal-button-container without closing the previous instance"],
    ]),
  );
  // The drawer's buttons are mounted right after the cart's visible ones, so those are named as the copy on show.
  const [hiddenIssue, ...others] = data.issues.filter((i) => i.ruleId === "hidden-render");
  expect(others).toEqual([]);
  expect([hiddenIssue.severity, hiddenIssue.title]).toEqual(["warning", "Buttons #2 is rendered into a hidden container while Buttons #1 shows the same button"]);
  expect(hiddenIssue.evidence.map((e) => e.label)).toEqual(['Buttons #2.render("#drawer-buttons")', "Rendered anyway", "Visible copy"]);
  const hidden = buttons[1].methods[0].target!;
  expect(hidden.visible).toBe(false);
  expect(hidden.hiddenReason).toBe("ancestor div#drawer has display: none");
  expect(buttons[2].methods[0]).toMatchObject({ outcome: "rejected", error: { message: "Document is ready and element #does-not-exist does not exist" } });
  expect(rules(data)).toContain("callback-errors");
});
