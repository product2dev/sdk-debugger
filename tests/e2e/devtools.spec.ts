import { test, expect, chromium, type BrowserContext, type CDPSession } from "@playwright/test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore — plain JS module
import { startServer } from "../../test-fixtures/server.mjs";
import { openInspected, type Harness } from "./helpers";
import { scenarios } from "./scenarios";

/**
 * The panel inside real Chrome DevTools. Playwright cannot see DevTools windows, so this test
 * drives them through the browser-level debugging protocol: it opens DevTools for the tab, waits
 * for the extension's devtools page, shows the panel, and reads the panel's state.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Minimal client for talking to a non-page target (DevTools pages) over the browser session. */
class TargetClient {
  private nextId = 1;
  private pending = new Map<number, (value: any) => void>();
  constructor(private browser: CDPSession, private sessionId: string) {
    browser.on("Target.receivedMessageFromTarget", (event: any) => {
      if (event.sessionId !== sessionId) return;
      const message = JSON.parse(event.message);
      const resolve = message.id && this.pending.get(message.id);
      if (resolve) {
        this.pending.delete(message.id);
        resolve(message);
      }
    });
  }
  static async attach(browser: CDPSession, targetId: string): Promise<TargetClient> {
    const { sessionId } = (await browser.send("Target.attachToTarget", { targetId, flatten: false })) as any;
    return new TargetClient(browser, sessionId);
  }
  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    const reply = new Promise<any>((resolve) => this.pending.set(id, resolve));
    await this.browser.send("Target.sendMessageToTarget", { sessionId: this.sessionId, message: JSON.stringify({ id, method, params }) });
    return reply;
  }
  async evaluate<T>(expression: string): Promise<T> {
    const message = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (message.error) throw new Error(JSON.stringify(message.error));
    if (message.result.exceptionDetails) throw new Error(message.result.exceptionDetails.exception?.description ?? "evaluation failed");
    return message.result.result.value as T;
  }
}

async function findTarget(browser: CDPSession, predicate: (t: any) => boolean, what: string): Promise<any> {
  let found: any;
  await expect
    .poll(
      async () => {
        const { targetInfos } = (await browser.send("Target.getTargets")) as any;
        found = targetInfos.find(predicate);
        return !!found;
      },
      { message: `waiting for ${what}`, timeout: 20_000 },
    )
    .toBe(true);
  return found;
}

let h: Harness;
let context: BrowserContext;

test.beforeAll(async () => {
  const server = await startServer(0);
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "ppi-devtools-"));
  const extensionDir = path.join(root, "dist-e2e");
  const v5 = await readFile(path.join(root, "test-fixtures/mock-sdk/v5.js"), "utf8");
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`, "--auto-open-devtools-for-tabs"],
  });
  await context.route(/^https:\/\/www\.paypal\.com\/sdk\/js/, (route) => route.fulfill({ contentType: "text/javascript", body: v5 }));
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

test("the PayPal panel works inside real DevTools", async () => {
  const { page } = await openInspected(h, "v5-server");
  await scenarios["v5-server"](page);

  const browser = await context.browser()!.newBrowserCDPSession();
  const origin = `chrome-extension://${h.extensionId}`;

  // DevTools loads the extension's devtools page for the inspected tab.
  const { targetInfos } = (await browser.send("Target.getTargets")) as any;
  const devtoolsPages = targetInfos.filter((t: any) => t.url === `${origin}/devtools.html`);
  expect(devtoolsPages.length).toBeGreaterThan(0);

  // Find the DevTools window that is inspecting our tab (its extension page can tell us).
  const inspectedUrl = page.url();
  let devtoolsPageTarget: any;
  for (const target of devtoolsPages) {
    const client = await TargetClient.attach(browser, target.targetId);
    const url = await client.evaluate<string>(`new Promise((resolve) => chrome.devtools.inspectedWindow.eval("location.href", (r) => resolve(String(r))))`);
    if (url === inspectedUrl) devtoolsPageTarget = target;
  }
  expect(devtoolsPageTarget).toBeDefined();
  const frontendTarget = targetInfos.find((t: any) => t.targetId === devtoolsPageTarget.parentFrameId || t.targetId === devtoolsPageTarget.openerId)
    ?? targetInfos.filter((t: any) => t.url.startsWith("devtools://devtools/"))[devtoolsPages.indexOf(devtoolsPageTarget)];
  const frontend = await TargetClient.attach(browser, frontendTarget.targetId);

  // Select the "PayPal" panel the way a person would without a mouse: DevTools' own
  // "previous panel" shortcut, until the extension's panel page has been loaded.
  const mac = process.platform === "darwin";
  const isPanel = (t: any) => t.url.startsWith(`${origin}/panel.html`);
  let panelTarget: any;
  for (let i = 0; i < 40 && !panelTarget; i++) {
    for (const type of ["rawKeyDown", "keyUp"]) {
      await frontend.send("Input.dispatchKeyEvent", { type, key: "[", code: "BracketLeft", windowsVirtualKeyCode: 219, modifiers: mac ? 4 : 2 });
    }
    await page.waitForTimeout(250);
    panelTarget = ((await browser.send("Target.getTargets")) as any).targetInfos.find(isPanel);
  }
  expect(panelTarget, "the PayPal panel page should load inside DevTools").toBeDefined();

  const panel = await TargetClient.attach(browser, panelTarget.targetId);
  let state: any;
  await expect
    .poll(
      async () => {
        state = await panel.evaluate(`(() => { const p = window.__ppi; if (!p) return null; return JSON.parse(JSON.stringify({
          inDevtools: typeof chrome.devtools !== "undefined" && typeof chrome.devtools.inspectedWindow.tabId === "number",
          hasTabsApi: typeof chrome.tabs !== "undefined",
          theme: document.documentElement.dataset.theme,
          detected: p.model.detected,
          components: p.model.components.map((c) => ({ api: c.api, callbacks: c.callbacks.map((cb) => cb.name), invocations: c.invocations.map((i) => i.name + ":" + i.outcome), uid: c.uid })),
          issues: p.issues.map((i) => i.ruleId),
          staticResult: p.staticResult && { source: p.staticResult.source, error: p.staticResult.error, findings: p.staticResult.findings.map((f) => ({ kinds: f.kinds, original: f.original && f.original.source, runtime: f.runtimeComponentUids })), scripts: p.staticResult.scripts.map((s) => s.status + ":" + s.map), links: p.staticResult.links },
          tabs: Array.from(document.querySelectorAll('[role="tab"]')).map((t) => t.textContent),
        })); })()`);
        return !!state && state.detected && !!state.staticResult && state.components[0]?.invocations.length >= 2;
      },
      { message: "panel state inside DevTools", timeout: 20_000 },
    )
    .toBe(true);

  console.log("devtools panel:", JSON.stringify({ inDevtools: state.inDevtools, hasTabsApi: state.hasTabsApi, theme: state.theme, source: state.staticResult.source, scripts: state.staticResult.scripts }));
  expect(state.inDevtools).toBe(true);
  expect(state.tabs.map((t: string) => t.replace(/\d+$/, ""))).toEqual(["Summary", "SDK Load", "Components", "Timeline", "Code", "Issues"]);
  expect(state.components[0]).toMatchObject({ api: "Buttons", callbacks: ["createOrder", "onApprove", "onCancel", "onError"], invocations: ["createOrder:resolved", "onApprove:resolved"] });
  // Sources came from DevTools itself (inspectedWindow.getResources), with the source map applied.
  expect(state.staticResult.source).toBe("devtools");
  expect(state.staticResult.error).toBeUndefined();
  expect(state.staticResult.findings[0].kinds).toEqual(expect.arrayContaining(["call:Buttons", "prop:createOrder"]));
  expect(state.staticResult.findings[0].original).toBe("src/v5-server/app.js");
  expect(state.staticResult.findings[0].runtime).toEqual([state.components[0].uid]);
  expect(state.staticResult.links[state.components[0].uid].original.source).toBe("src/v5-server/app.js");

  // "Download network log (HAR)" saves what DevTools itself recorded, redacted. The file is caught
  // on its way to the download, since DevTools windows have no download events to listen to.
  const har = await panel.evaluate<any>(`(async () => {
    const blobs = [];
    const createObjectURL = URL.createObjectURL;
    URL.createObjectURL = (blob) => (blobs.push(blob), createObjectURL.call(URL, blob));
    document.querySelector('[data-testid="har-download"]').click();
    for (let i = 0; i < 100 && !blobs.length; i++) await new Promise((r) => setTimeout(r, 50));
    URL.createObjectURL = createObjectURL;
    if (!blobs.length) return null;
    const log = JSON.parse(await blobs[0].text()).log;
    return { version: log.version, comment: log.comment, urls: log.entries.map((e) => e.request.url), note: document.querySelector(".tools .muted")?.textContent };
  })()`);
  expect(har).not.toBeNull();
  expect(har.version).toBe("1.2");
  // (The page's own document is only there if DevTools finished opening before the reload.)
  expect(har.urls).toContain(`${h.baseUrl}/api/orders`);
  expect(har.comment).toContain("removed from this file");
  expect(har.note).toContain("Network log downloaded");
});
