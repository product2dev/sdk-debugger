import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launch, openInspected, openPanel, tabIdOf, waitForPanel, type Harness } from "./helpers";
import { scenarios } from "./scenarios";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

let h: Harness;
const requestedHosts = new Set<string>();
test.beforeAll(async () => {
  h = await launch({ extension: true });
  h.context.on("request", (r) => {
    try {
      const url = new URL(r.url());
      if (url.protocol === "http:" || url.protocol === "https:") requestedHosts.add(url.hostname);
    } catch {
      /* ignore */
    }
  });
});
test.afterAll(async () => {
  await h.close();
});

const badge = (tabId: number) => h.worker!.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
const registered = () => h.worker!.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).map((s) => ({ id: s.id, world: s.world, runAt: s.runAt, allFrames: s.allFrames, matches: s.matches })));

test("instrumentation is off until the site is enabled, and can be switched off again", async () => {
  // Off by default: nothing is injected.
  const page = await h.context.newPage();
  await page.goto(`${h.baseUrl}/v5-server/`);
  await expect(page.locator("#status")).toContainText("buttons rendered");
  const untouched = () =>
    page.evaluate(() => ({
      installed: (window as any).__ppi_installed__ === true,
      trapped: typeof Object.getOwnPropertyDescriptor(window, "paypal")?.get === "function",
      fetchIsNative: /\{\s*\[native code\]\s*\}/.test(Function.prototype.toString.call(window.fetch)) && window.fetch.name === "fetch",
    }));
  expect(await untouched()).toMatchObject({ installed: false, trapped: false });
  expect(await registered()).toEqual([]);
  const tabId = await tabIdOf(h, page);
  expect(await badge(tabId)).toBe("");

  // Enable through the popup.
  const popup = await h.context.newPage();
  await popup.goto(`chrome-extension://${h.extensionId}/popup.html?tabId=${tabId}`);
  await expect(popup.locator("#site")).toHaveText("http://localhost");
  await expect(popup.locator("#enabled")).not.toBeChecked();
  await expect(popup.locator("#note")).toContainText("Off.");
  await expect(popup.locator("#hint")).toContainText("PayPal");
  const reloaded = page.waitForEvent("load");
  await popup.locator("#toggle-row").click();
  await reloaded;
  await expect(page.locator("#status")).toContainText("buttons rendered");
  expect(await untouched()).toMatchObject({ installed: true, trapped: true });

  // Registered as the brief requires: MAIN world, document_start, all frames, only this site.
  const scripts = await registered();
  expect(scripts).toHaveLength(2);
  expect(scripts.find((s) => s.id === "ppi-main")).toMatchObject({ world: "MAIN", runAt: "document_start", allFrames: true, matches: ["http://localhost/*"] });
  expect(scripts.find((s) => s.id === "ppi-relay")).toMatchObject({ world: "ISOLATED", runAt: "document_start", allFrames: true });

  // Badge and popup status: detected, and the fixture has no errors or warnings.
  await expect.poll(() => badge(tabId)).toBe("✓");
  await expect(popup.locator("#enabled")).toBeChecked();
  await expect(popup.locator("#detected")).toHaveText("PayPal SDK detected");
  await expect(popup.locator("#counts")).toContainText("1 info");

  // Disable again: the tab reloads untouched.
  const reloadedAgain = page.waitForEvent("load");
  await popup.locator("#toggle-row").click();
  await reloadedAgain;
  await expect(page.locator("#status")).toContainText("buttons rendered");
  expect(await untouched()).toMatchObject({ installed: false, trapped: false });
  expect(await registered()).toEqual([]);
  expect(await badge(tabId)).toBe("");
  await popup.close();
  await page.close();
});

test("badge counts problems", async () => {
  const { page, tabId } = await openInspected(h, "v5-client-order");
  await scenarios["v5-client-order"](page);
  // 1 error (currency) + 3 warnings (client-side order, no onError, commit vs user_action)
  await expect.poll(() => badge(tabId)).toBe("4");
});

test("panel shows an empty state for a tab that is not being inspected", async () => {
  const blank = await h.context.newPage();
  await blank.goto("about:blank");
  const panel = await openPanel(h, 999_999);
  await expect(panel.getByTestId("empty-state")).toContainText("Enable on this site");
});

test("redaction is on by default; show raw reveals captured values", async () => {
  const { page, tabId } = await openInspected(h, "v6-onetime");
  await scenarios["v6-onetime"](page);
  const panel = await openPanel(h, tabId);
  const hasSession = (d: any) => d.model.components.some((c: any) => c.invocations.some((i: any) => i.name === "onApprove"));
  let data = await waitForPanel(panel, hasSession);
  const instance = () => data.model.components.find((c) => c.api === "createInstance")!;
  const approve = () => data.model.components.flatMap((c) => c.invocations).find((i) => i.name === "onApprove")!;
  // The client token, like the client ID, is public and never redacted.
  expect((instance().config as any).clientToken).toContain("PLACEHOLDER-CLIENT-TOKEN");
  expect((approve().args[0] as any).payerId).toBe("[redacted]");

  const reports = () =>
    panel.evaluate(async () => {
      const p = (window as any).__ppi;
      return { markdown: (await p.markdown()) as string, json: JSON.stringify(await p.json()) };
    });
  const redacted = await reports();
  expect(redacted.markdown).toContain("Redaction:** on");
  for (const text of [redacted.markdown, redacted.json]) {
    expect(text).toContain("PLACEHOLDER-CLIENT-TOKEN");
    expect(text).not.toContain("MOCKPAYER123");
  }

  await expect(panel.getByTestId("raw-toggle")).not.toBeChecked();
  await panel.getByTestId("raw-toggle").check();
  data = await waitForPanel(panel, (d) => hasSession(d) && (d.model.components.flatMap((c) => c.invocations).find((i) => i.name === "onApprove")!.args[0] as any).payerId !== "[redacted]");
  expect((approve().args[0] as any).payerId).toBe("MOCKPAYER123");
  await expect(panel.locator(".banner")).toContainText("Raw values are shown");
  const raw = await reports();
  expect(raw.markdown).toContain("Redaction:** OFF");
  expect(raw.json).toContain("MOCKPAYER123");
  expect(JSON.parse(raw.json).redacted).toBe(false);
});

test("exports redact secrets in the page's address, wherever it appears", async () => {
  const { page, tabId } = await openInspected(h, "v6-onetime");
  // The address a buyer comes back to carries a token; inline scripts put it into stack traces too.
  await page.goto(`${h.baseUrl}/v6-onetime/?token=EC-SECRET123&step=2`);
  await scenarios["v6-onetime"](page);
  const panel = await openPanel(h, tabId);
  const data = await waitForPanel(panel, (d) => d.staticResult !== null && d.model.components.some((c) => c.invocations.length > 0));
  // What the export is checked against: the capture does hold the address, in stack traces as well.
  const stacks = await panel.evaluate(() => JSON.stringify((window as any).__ppi.events.map((e: any) => e.stack ?? [])));
  expect(stacks).toContain("?token=EC-SECRET123");

  const reports = () =>
    panel.evaluate(async () => {
      const p = (window as any).__ppi;
      return { markdown: (await p.markdown()) as string, json: JSON.stringify(await p.json()) };
    });
  const redacted = await reports();
  for (const text of [redacted.markdown, redacted.json]) {
    expect(text).not.toContain("EC-SECRET123");
    expect(text).toContain("/v6-onetime/?token=[redacted]&step=2");
  }
  // Redacting the addresses does not cost the report its code: call sites and findings are still there.
  const json = JSON.parse(redacted.json);
  expect(json.page).toBe(`${h.baseUrl}/v6-onetime/?token=[redacted]&step=2`);
  expect(json.staticFindings.length).toBe(data.staticResult!.findings.filter((f) => f.relevance !== "weak").length);
  expect(json.components.every((c: any) => c.callSite)).toBe(true);
  expect(json.issues.map((i: any) => i.ruleId)).toEqual(data.issues.map((i) => i.ruleId));

  await panel.getByTestId("raw-toggle").check();
  await expect(panel.locator(".banner")).toContainText("Raw values are shown");
  // (The panel publishes its new state a moment after the banner appears.)
  await expect.poll(async () => (await reports()).markdown).toContain("Redaction:** OFF");
  const raw = await reports();
  expect(raw.markdown).toContain("?token=EC-SECRET123&step=2");
  expect(raw.json).toContain("EC-SECRET123");
  await panel.close();
  await page.close();
});

test("request and response bodies are captured only when switched on", async () => {
  const { page, tabId } = await openInspected(h, "v5-server");
  const panel = await openPanel(h, tabId);
  await expect(panel.getByTestId("bodies-toggle")).not.toBeChecked();
  await panel.getByTestId("bodies-toggle").check();
  // The setting is saved asynchronously: reloading before it is stored lets the first request of
  // the checkout run with bodies still off.
  await expect.poll(() => panel.evaluate(async () => ((await chrome.storage.local.get("settings")).settings as any)?.captureBodies)).toBe(true);
  await page.bringToFront();
  await page.reload();
  await scenarios["v5-server"](page);
  // A response body is read asynchronously, so its event can arrive after the callback has ended.
  const data = await waitForPanel(panel, (d) => {
    const invocations = d.model.components[0]?.invocations ?? [];
    return invocations.length >= 2 && invocations.slice(0, 2).every((i) => i.network[0]?.responseBody !== undefined);
  });
  const [create, approve] = data.model.components[0].invocations;
  expect(JSON.parse(create.network[0].requestBody!)).toEqual({ cart: { items: [{ sku: "ACME-TSHIRT-M", quantity: 1 }], currency: "USD" } });
  expect(JSON.parse(create.network[0].responseBody!)).toMatchObject({ status: "CREATED" });
  // Personal data in a captured body is still redacted by default.
  expect(approve.network[0].responseBody).toContain('"status":"COMPLETED"');
  expect(approve.network[0].responseBody).not.toContain("buyer@example.com");

  await panel.getByTestId("tabbtn-components").click();
  await panel.getByTestId("invocation").first().locator("summary").click();
  await expect(panel.getByTestId("network-table").first()).toContainText("ACME-TSHIRT-M");

  await panel.getByTestId("bodies-toggle").uncheck();
  await page.reload();
  await scenarios["v5-server"](page);
  const after = await waitForPanel(panel, (d) => (d.model.components[0]?.invocations.length ?? 0) >= 2 && d.model.components[0].invocations[0].network[0].requestBody === undefined);
  expect(after.model.components[0].invocations[0].network[0].responseBody).toBeUndefined();
});

test("the panel follows the tab across navigations", async () => {
  const { page, tabId } = await openInspected(h, "v5-server");
  const panel = await openPanel(h, tabId);
  let data = await waitForPanel(panel, (d) => d.model.components.length === 1);
  expect(data.model.pageUrl).toContain("/v5-server/");
  expect(data.model.loads[0].parsed.params["enable-funding"]).toBe("venmo");

  await page.goto(`${h.baseUrl}/v5-namespace/`);
  data = await waitForPanel(panel, (d) => d.model.pageUrl.includes("/v5-namespace/") && d.model.components.length === 1 && d.staticResult !== null && d.staticResult.findings.length > 0);
  expect(data.model.loads).toHaveLength(1);
  expect(data.model.loads[0].parsed.namespace).toBe("acme-pay");
  expect(data.model.components[0].namespace).toBe("acme-pay");
  expect(data.staticResult!.findings[0].scriptUrl).toContain("/v5-namespace/app.min.js");
  await expect(panel.getByTestId("tab-summary")).toContainText('window["acme-pay"]');

  // A page on the enabled site with no PayPal on it.
  await page.goto(`${h.baseUrl}/`);
  await expect(panel.getByTestId("empty-state")).toBeVisible();
});

test("an SDK loaded by Braintree's loadPayPalSDK() is reported on the summary", async () => {
  // A stand-in for braintree-web: the real one needs merchant credentials. It inserts the PayPal
  // script the way paypalCheckout.loadPayPalSDK() does, including its integration-source tag.
  await h.context.route(/^https:\/\/js\.braintreegateway\.com\/web\//, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `window.braintree = { paypalCheckout: { loadPayPalSDK: function (o) { return new Promise(function (resolve) {
        var s = document.createElement("script");
        s.setAttribute("data-sdk-integration-source", "BRAINTREE_WEB_SDK");
        s.setAttribute("data-page-type", "checkout");
        s.onload = resolve;
        s.src = "https://www.paypal.com/sdk/js?components=buttons&intent=capture&currency=" + o.currency + "&client-id=test";
        document.head.insertBefore(s, document.head.firstElementChild);
      }); } } };`,
    }),
  );
  await h.context.route("**/braintree-page/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><title>Braintree page</title>
        <script src="https://js.braintreegateway.com/web/3.100.0/js/paypal-checkout.min.js"></script></head>
        <body><div id="pp"></div><pre id="status"></pre><script>
          braintree.paypalCheckout.loadPayPalSDK({ currency: "USD" }).then(function () {
            return paypal.Buttons({ createOrder: function () { return "X"; }, onApprove: function () {} }).render("#pp");
          }).then(function () { document.getElementById("status").textContent = "rendered"; });
        </script></body></html>`,
    }),
  );
  const { page, tabId } = await openInspected(h, "braintree-page");
  await expect(page.locator("#status")).toHaveText("rendered");
  const panel = await openPanel(h, tabId);
  const data = await waitForPanel(panel, (d) => d.model.components.length === 1 && d.model.loaders.length === 1);
  expect(data.model.loads[0].parsed.wrapper).toBe("braintree-web");
  expect(data.model.loaders[0]).toMatchObject({ library: "braintree-web", version: "3.100.0", paypalCheckout: true });
  await expect(panel.getByTestId("loaded-by")).toContainText("Braintree Web SDK");
  await expect(panel.getByTestId("loaded-by")).not.toContainText("Probably");
  await expect(panel.getByTestId("summary-text")).toContainText("loaded by the Braintree Web SDK");
  await panel.getByTestId("tabbtn-sdk").click();
  await expect(panel.getByTestId("sdk-load")).toContainText("braintree-web");
});

test("checkout attempts: the window, the outcome, and (opted in) the PayPal pages the buyer reached", async () => {
  // Stand-in for PayPal's checkout window. The test build is granted paypal.com, which is what the
  // "Follow the PayPal window" switch asks for.
  await h.context.route(/^https:\/\/www\.paypal\.com\/(checkoutnow|signin|checkoutweb)/, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Pay with PayPal</title><p>mock PayPal window</p>" }),
  );
  const { page, tabId } = await openInspected(h, "v5-server");
  await expect(page.locator("#status")).toContainText("buttons rendered");

  // Attempt 1: the buyer opens PayPal, moves to the login page, hits an error page and closes.
  const popupOpened = h.context.waitForEvent("page");
  await page.evaluate(() => {
    (window as any).__pp = window.open("https://www.paypal.com/checkoutnow?token=EC-SECRETTOKEN123&email=jane@example.com", "pp", "width=400,height=600");
    (window as any).__mockPayPalSDK.nextOutcome = "cancel";
  });
  const popup = await popupOpened;
  await popup.waitForLoadState();
  await page.locator(".mock-paypal-button").click();
  await expect(page.locator("#status")).toContainText("cancelled");
  await popup.evaluate(() => history.pushState({}, "", "/signin?returnUri=secret-return"));
  await popup.goto("https://www.paypal.com/checkoutweb/genericError?code=REVGQVVMVA%3D%3D&atomic-event-state=SECRETSTATE");
  await popup.close();

  // Attempt 2: approved.
  await page.locator(".mock-paypal-button").click();
  await expect(page.locator("#status")).toContainText("order captured: COMPLETED");

  const panel = await openPanel(h, tabId);
  const data = await waitForPanel(panel, (d) => d.model.attempts.length === 2 && d.model.attempts[1].outcome === "approved" && d.model.attempts[0].pages.some((p) => p.phase === "closed"));
  const [first, second] = data.model.attempts;
  expect(first.outcome).toBe("cancelled");
  expect(first.orderId).toMatch(/^FIXTURE-ORDER-/);
  expect(first.window).toMatchObject({ context: "popup" });
  expect(first.window!.closeT).toBeGreaterThanOrEqual(first.window!.openT);
  expect(first.pages.filter((p) => p.phase === "navigated").map((p) => p.path)).toEqual(["/checkoutnow", "/signin", "/checkoutweb/genericError"]);
  expect(first.furthest).toBe("Last PayPal page: /checkoutweb/genericError (error code DEFAULT).");
  expect(second.pages).toEqual([]);
  expect(second.window?.closeT).toBeDefined();
  // Nothing from the PayPal window's query strings is kept.
  expect(JSON.stringify(data.model)).not.toMatch(/SECRET|jane@example\.com|returnUri/);

  await expect(panel.getByTestId("attempt-summary")).toContainText("2 · 1 cancelled by buyer, 1 approved");
  await panel.getByTestId("tabbtn-timeline").click();
  const cards = panel.getByTestId("attempt");
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText("Cancelled by buyer");
  await expect(cards.first()).toContainText("PayPal page /checkoutweb/genericError");
  await expect(cards.first()).toContainText("error code DEFAULT");
  await expect(cards.nth(1)).toContainText("Approved");
  await expect(cards.nth(1)).toContainText("PayPal window opened");
  await expect(cards.nth(1).getByTestId("follow-hint")).toBeVisible();
  await expect(cards.nth(1)).toContainText("POST /api/orders");

  // Inside createOrder: the API call it made, the functions on the way to it, and what it returned.
  await waitForPanel(panel, (d) => d.staticResult !== null && Object.keys(d.staticResult.requestCode).length >= 2);
  const trace = cards.nth(1).getByTestId("callback-trace").first();
  await expect(trace).toContainText("Inside createOrder");
  const request = trace.getByTestId("trace-request");
  await expect(request).toHaveCount(1);
  await expect(request).toContainText("POST /api/orders");
  await expect(request).toContainText("201");
  // Two functions deep (createOrderOnServer → postJson), located in the original source.
  await expect(request.getByTestId("trace-chain").locator(".mono").first()).toHaveText("createOrderOnServer → postJson");
  await expect(request.getByTestId("trace-chain")).toContainText("src/v5-server/app.js:12");
  await expect(trace.getByTestId("trace-returned")).toContainText("FIXTURE-ORDER-");
  await expect(trace.getByTestId("trace-checks")).toHaveCount(0);
  // The code of the function that made the call is one click away.
  await trace.getByTestId("trace-code-link").first().click();
  await expect(panel.locator(".card.focused").getByTestId("request-chip").first()).toContainText("makes a request during createOrder");
  await expect(panel.locator(".card.focused").getByTestId("finding-code")).toContainText("fetch");
});

test("SDK use inside a same-site iframe is captured", async () => {
  const { page, tabId } = await openInspected(h, "iframe-host");
  const frame = page.frameLocator("#checkout-frame");
  await expect(frame.locator("#status")).toContainText("buttons rendered");
  await frame.locator(".mock-paypal-button").click();
  await expect(frame.locator("#status")).toContainText("order captured: COMPLETED");
  const panel = await openPanel(h, tabId);
  const data = await waitForPanel(panel, (d) => (d.model.components[0]?.invocations.length ?? 0) >= 2);
  expect(data.model.pageUrl).toContain("/iframe-host/");
  expect(data.model.components[0].frameId).not.toBe(0);
  expect(data.model.components[0].frameUrl).toContain("/v5-server/");
  expect(data.model.loads[0].isTop).toBe(false);
  await panel.getByTestId("tabbtn-sdk").click();
  await expect(panel.getByTestId("sdk-load")).toContainText("/v5-server/");
});

test("checkout inside a frame from another hostname is pointed out and can be inspected", async () => {
  const { page, tabId } = await openInspected(h, "iframe-cross-site");
  const frame = page.frameLocator("#checkout-frame");
  await expect(frame.locator("#status")).toContainText("buttons rendered");
  const panel = await openPanel(h, tabId);
  // Only the top page's site is enabled: nothing is captured, and the panel says where to look.
  const before = await waitForPanel(panel, (d) => d.model.embeddedFrames.length === 1);
  expect(before.model.components).toHaveLength(0);
  expect(before.model.embeddedFrames[0]).toMatchObject({ site: "http://127.0.0.1", inspected: false });
  await panel.getByTestId("tabbtn-components").click();
  await expect(panel.getByTestId("frame-notice")).toContainText("No PayPal button was captured");
  await expect(panel.getByTestId("frame-site")).toContainText("http://127.0.0.1");

  // One click inspects the frame's site as well; the page reloads and the buttons are captured.
  const reloaded = page.waitForEvent("load");
  await panel.getByTestId("frame-inspect").click();
  await reloaded;
  await expect(frame.locator("#status")).toContainText("buttons rendered");
  await frame.locator(".mock-paypal-button").click();
  await expect(frame.locator("#status")).toContainText("order captured: COMPLETED");
  const after = await waitForPanel(panel, (d) => (d.model.components[0]?.invocations.length ?? 0) >= 2);
  expect(after.model.components[0].frameUrl).toContain("//127.0.0.1");
  expect(after.model.embeddedFrames[0]).toMatchObject({ site: "http://127.0.0.1", inspected: true });
  expect(after.model.uncapturedButtons).toBe(0);
  await panel.getByTestId("tabbtn-timeline").click();
  await expect(panel.getByTestId("callback-trace").first()).toContainText("Inside createOrder");

  // And it can be switched off again from the same place.
  const reloadedAgain = page.waitForEvent("load");
  await panel.getByTestId("tabbtn-components").click();
  await panel.getByTestId("frame-stop").click();
  await reloadedAgain;
  await waitForPanel(panel, (d) => d.model.embeddedFrames.length === 1 && !d.model.embeddedFrames[0].inspected && d.model.components.length === 0);
});

test("all six tabs render, with timeline, issues and exports", async () => {
  const { page, tabId } = await openInspected(h, "v5-client-order");
  await scenarios["v5-client-order"](page);
  const panel = await openPanel(h, tabId);
  await waitForPanel(panel, (d) => d.staticResult !== null && (d.model.components[0]?.invocations.length ?? 0) >= 2);

  for (const tab of ["summary", "sdk", "components", "timeline", "code", "issues"]) {
    await panel.getByTestId(`tabbtn-${tab}`).click();
    await expect(panel.getByTestId(`tab-${tab}`)).toBeVisible();
  }

  // Summary
  await panel.getByTestId("tabbtn-summary").click();
  await expect(panel.getByTestId("count-error")).toContainText("1");
  await expect(panel.getByTestId("count-warning")).toContainText("3");
  await expect(panel.getByTestId("client-id")).toHaveText("test");

  // Timeline: chronological, with the checkout flow in order
  await panel.getByTestId("tabbtn-timeline").click();
  const rows = await panel.locator("table.timeline tbody tr").evaluateAll((trs) => trs.map((tr) => ({ ms: Number(tr.children[0].textContent), text: tr.children[2].textContent ?? "" })));
  expect(rows.map((r) => r.ms)).toEqual([...rows.map((r) => r.ms)].sort((a, b) => a - b));
  const order = ["Page started loading", "SDK script found in HTML (v5)", "SDK script finished running", "paypal.Buttons() → Buttons #1", "Buttons #1.render()", "createOrder called", "actions.order.create()", "createOrder resolved", "onApprove called", "actions.order.capture()", "onApprove resolved"];
  let cursor = 0;
  for (const row of rows) if (cursor < order.length && row.text.includes(order[cursor])) cursor++;
  expect(cursor).toBe(order.length);
  // Offsets count from the start of the page load, and the SDK's download is on the timeline.
  expect(rows[0]).toEqual({ ms: 0, text: expect.stringContaining("Page started loading") });
  expect(rows.some((r) => r.text.includes("SDK script download started"))).toBe(true);
  expect(rows.some((r) => r.text.includes("SDK script downloaded"))).toBe(true);
  const timing = await panel.getByTestId("load-timing-row").first().locator("td").allInnerTexts();
  expect(timing).toHaveLength(5);
  for (const cell of timing.slice(1)) expect(cell).toMatch(/^\+\d/);
  // Filtering
  await panel.locator(".filter", { hasText: "Callback" }).locator("input").uncheck();
  await expect(panel.locator('table.timeline tr[data-kind="callback"]')).toHaveCount(0);
  await expect(panel.locator('table.timeline tr[data-kind="create"]')).toHaveCount(1);

  // Issues: evidence, docs links, and a jump to the component
  await panel.getByTestId("tabbtn-issues").click();
  const issue = panel.locator('[data-testid="issue"][data-rule="client-side-order"]');
  await expect(issue).toContainText("actions.order.create() was called");
  await expect(issue.locator('a[href^="https://developer.paypal.com/"]')).toHaveCount(1);
  await issue.locator("a.jump").first().click();
  await expect(panel.getByTestId("component-card")).toBeVisible();
  await expect(panel.locator(".card.focused")).toHaveCount(1);

  // Code blocks have copy buttons
  await panel.getByTestId("callback-source").first().hover();
  await panel.getByTestId("callback-source").first().getByRole("button", { name: "Copy" }).click();
  await expect(panel.getByTestId("callback-source").first().getByRole("button")).toHaveText(/Copied|Copy failed/);

  // Exports
  await panel.getByTestId("export-menu").click();
  await panel.getByTestId("copy-md").click();
  await expect(panel.locator(".tools")).toContainText(/Markdown report copied|Copy failed/);
  const download = panel.waitForEvent("download");
  await panel.getByRole("button", { name: "Download Markdown" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("paypal-integration-localhost.md");
  const markdown = await readFile(await file.path(), "utf8");
  for (const heading of ["# PayPal integration report", "## Summary", "## Issues", "## SDK loads", "## Components", "## Timeline", "## Static code findings"]) {
    expect(markdown).toContain(heading);
  }
  expect(markdown).toContain("### ERROR: Order currency EUR does not match the SDK's currency USD");
  expect(markdown).toContain("| `client-id` | `test` |");
  // Callback sources in the report are pretty-printed.
  expect(markdown).toMatch(/#### createOrder[\s\S]*?```js\nfunction \(e, n\) \{\n {2}return n\.order\.create\(\{/);

  const downloadJson = panel.waitForEvent("download");
  await panel.getByRole("button", { name: "Download JSON" }).click();
  const json = JSON.parse(await readFile(await (await downloadJson).path(), "utf8"));
  expect(json.redacted).toBe(true);
  expect(json.issues.map((i: any) => i.ruleId)).toContain("client-side-order");
  expect(json.components[0].callbacks.map((c: any) => c.name)).toEqual(["createOrder", "onApprove"]);
  expect(json.components[0].invocations[0].actionCalls[0].path).toBe("order.create");
  expect(json.staticFindings.length).toBeGreaterThan(0);
  expect(json.timeline.length).toBeGreaterThan(8);
});

test("privacy: minimal permissions, and nothing is sent anywhere", async () => {
  // The shipped manifest (not the test build) asks for no host access up front.
  const manifest = JSON.parse(await readFile(path.join(root, "dist/manifest.json"), "utf8"));
  expect(manifest.manifest_version).toBe(3);
  // "debugger" records the popup's network log; Chrome does not allow it to be optional.
  expect(manifest.permissions.sort()).toEqual(["activeTab", "debugger", "scripting", "storage"]);
  expect(manifest.host_permissions).toBeUndefined();
  expect(manifest.optional_permissions).toBeUndefined();
  expect(manifest.optional_host_permissions).toEqual(["http://*/*", "https://*/*"]);
  expect(manifest.content_scripts).toBeUndefined(); // registered at runtime, per enabled site

  // The service worker and the relay contain no way to make a network request.
  for (const file of ["background.js", "relay.js"]) {
    const code = await readFile(path.join(root, "dist", file), "utf8");
    expect(code).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|importScripts/);
  }
  // The page script observes fetch/XHR but never builds a request of its own.
  const inject = await readFile(path.join(root, "dist/inject.js"), "utf8");
  expect(inject).not.toMatch(/new\s+(win\.)?XMLHttpRequest|WebSocket|sendBeacon|EventSource|https?:\/\/(?!www\.w3\.org)[a-z]/i);

  // Across this whole test file, the browser only ever talked to the fixture server and to the
  // (mocked) PayPal SDK URLs that the fixture pages themselves load.
  // js.braintreegateway.com is the (mocked) Braintree script that the Braintree test page loads.
  // 127.0.0.1 is the same fixture server, used as the "other hostname" by the cross-site frame test.
  const allowed = new Set(["localhost", "127.0.0.1", "www.paypal.com", "www.sandbox.paypal.com", "js.braintreegateway.com"]);
  expect(requestedHosts.has("localhost")).toBe(true);
  expect([...requestedHosts].filter((host) => !allowed.has(host))).toEqual([]);
});
