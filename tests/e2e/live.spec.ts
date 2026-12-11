import { test, expect, chromium } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore — plain JS module
import { startServer } from "../../test-fixtures/server.mjs";
import { openInspected, openPanel, waitForPanel, type Harness } from "./helpers";

/**
 * Optional: runs the inspector against the REAL PayPal SDK (no mock), to check that the hooks fit
 * what PayPal actually serves. Needs network access, so it only runs with PPI_LIVE=1.
 */
test.skip(!process.env.PPI_LIVE, "set PPI_LIVE=1 to run against the real PayPal SDK");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let h: Harness;

test.beforeAll(async () => {
  const server = await startServer(0);
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "ppi-live-"));
  const extensionDir = path.join(root, "dist-e2e");
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  h = {
    context,
    baseUrl: `http://localhost:${(server.address() as { port: number }).port}`,
    extensionId: new URL(worker.url()).host,
    worker,
    async close() {
      await context.close();
      await new Promise((resolve) => server.close(resolve));
      await rm(userDataDir, { recursive: true, force: true });
    },
  };
});
test.afterAll(async () => {
  await h?.close();
});

test("real v5 SDK: Buttons are captured and still render", async () => {
  const { page, tabId } = await openInspected(h, "v5-server");
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.reload();
  await expect(page.locator("#status")).toContainText("buttons rendered", { timeout: 30_000 });
  // The real SDK renders its buttons in an iframe inside the container.
  await expect(page.locator("#paypal-button-container iframe").first()).toBeAttached({ timeout: 30_000 });
  // Statics on the real factory are still reachable through the wrapper.
  expect(await page.evaluate(() => typeof (window as any).paypal.Buttons.driver)).toBe("function");

  const panel = await openPanel(h, tabId);
  const data = await waitForPanel(panel, (d) => d.model.components.some((c) => c.api === "Buttons" && c.methods.some((m) => m.method === "render" && m.outcome === "resolved")));
  const buttons = data.model.components.find((c) => c.api === "Buttons")!;
  expect(data.model.globals[0].generation).toBe("v5");
  expect(data.model.globals[0].version).toMatch(/^5\.\d+\.\d+/);
  expect(data.model.globals[0].keys).toEqual(expect.arrayContaining(["Buttons", "FUNDING", "version"]));
  expect(buttons.callbacks.map((c) => c.name)).toEqual(["createOrder", "onApprove", "onCancel", "onError"]);
  expect(buttons.callSite!.url).toContain("/v5-server/app.min.js");
  expect(buttons.methods.find((m) => m.method === "render")!.target).toMatchObject({ selector: "#paypal-button-container", exists: true });
  expect(data.model.env).toBe("sandbox");
  console.log("real v5:", data.model.globals[0].version, "| methods:", buttons.methods.map((m) => `${m.method}→${m.outcome}`).join(", "), "| env evidence:", JSON.stringify(data.model.envEvidence), "| page errors:", JSON.stringify(errors));
  expect(errors).toEqual([]);

  // Click the real button (it lives in PayPal's iframe). The SDK then calls the merchant's
  // createOrder across the iframe boundary — through the inspector's wrapper.
  const popup = h.context.waitForEvent("page", { timeout: 20_000 }).catch(() => null);
  await page.frameLocator("#paypal-button-container iframe.component-frame").locator('[data-funding-source="paypal"]').first().click({ timeout: 20_000 });
  const clicked = await waitForPanel(panel, (d) => d.model.components.some((c) => c.invocations.some((i) => i.name === "createOrder" && i.outcome !== undefined)));
  const create = clicked.model.components.flatMap((c) => c.invocations).find((i) => i.name === "createOrder")!;
  expect(create.outcome).toBe("resolved");
  expect(create.value).toMatch(/^FIXTURE-ORDER-\d+$/);
  expect(create.network.map((n) => `${n.method} ${new URL(n.url).pathname} ${n.status}`)).toEqual(["POST /api/orders 201"]);
  await expect(page.locator("#status")).toContainText("order created: FIXTURE-ORDER");
  console.log("real v5 click: createOrder →", create.outcome, create.value, "| args:", JSON.stringify(create.args[0]));
  // The real SDK's overlay tells the inspector that PayPal's window is open, and the (granted)
  // paypal.com permission gives the page the popup is on.
  const open = await waitForPanel(panel, (d) => d.model.checkoutWindows.length === 1 && d.model.paypalPages.some((p) => p.phase === "navigated"));
  expect(open.model.checkoutWindows[0].closeT).toBeUndefined();
  await (await popup)?.close().catch(() => undefined);
  const closed = await waitForPanel(panel, (d) => d.model.checkoutWindows[0]?.closeT !== undefined && d.model.attempts[0]?.terminals.length > 0);
  const attempt = closed.model.attempts[0];
  console.log("real v5 attempt:", attempt.outcome, "| window:", closed.model.checkoutWindows[0].context, "| pages:", attempt.pages.map((p) => `${p.phase}:${p.path ?? ""}${p.errorCode ? `(${p.errorCode})` : ""}`).join(" "), "| terminals:", attempt.terminals.map((t) => t.name).join(","), "|", attempt.furthest);
  expect(closed.model.checkoutWindows[0].context).toBe("popup");
  // The popup's opening time is the moment Chrome created its window, not the later overlay.
  const w = closed.model.checkoutWindows[0];
  console.log("real v5 window: opened", Math.round(w.openT - attempt.startT), "ms after the attempt started; overlay", Math.round(w.overlayT - w.openT), "ms after the popup");
  expect(closed.model.openedWindows.map((o) => o.t)).toContain(w.openT);
  expect(w.openT).toBeLessThanOrEqual(w.overlayT);
  expect(attempt.orderId).toMatch(/^FIXTURE-ORDER-\d+$/);
  expect(attempt.pages.length).toBeGreaterThan(0);
  expect(JSON.stringify(attempt.pages)).not.toMatch(/atomic-event-state|token=/);

  // The sandbox iframe PayPal rendered is picked up as evidence of the environment.
  const withEvidence = await waitForPanel(panel, (d) => d.model.envEvidence.length > 0);
  expect(withEvidence.model.envEvidence[0].env).toBe("sandbox");
});

test("real v6 core: createInstance is captured", async () => {
  const { page, tabId } = await openInspected(h, "v6-onetime");
  await page.reload();
  // With the placeholder client token PayPal rejects createInstance; the page reports that itself.
  await expect(page.locator("#status")).toContainText(/setup failed|paypal button ready/, { timeout: 30_000 });
  const panel = await openPanel(h, tabId);
  const data = await waitForPanel(panel, (d) => d.model.components.some((c) => c.api === "createInstance" && c.methods.some((m) => m.outcome !== undefined)));
  const instance = data.model.components.find((c) => c.api === "createInstance")!;
  expect(data.model.globals.find((g) => g.generation === "v6")!.version).toMatch(/^6\./);
  expect(data.model.loads[0].parsed).toMatchObject({ generation: "v6", env: "sandbox" });
  expect(instance.config).toMatchObject({ components: ["paypal-payments"], pageType: "checkout" });
  expect(instance.callSite!.url).toContain("/v6-onetime/app.min.js");
  console.log("real v6:", data.model.globals.map((g) => g.version).join(","), "| createInstance →", instance.methods[0].outcome, instance.methods[0].error?.message ?? "", "| status:", (await page.locator("#status").textContent())!.trim());
});
