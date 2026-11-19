import { chromium, expect, type BrowserContext, type Page, type Worker } from "@playwright/test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore — plain JS module
import { startServer } from "../../test-fixtures/server.mjs";
import type { Model } from "../../src/analysis/model";
import type { Issue } from "../../src/detectors/types";
import type { StaticResult } from "../../src/panel/static-runner";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const extensionDir = path.join(root, "dist-e2e");

export interface Harness {
  context: BrowserContext;
  baseUrl: string;
  extensionId?: string;
  worker?: Worker;
  close(): Promise<void>;
}

/** Serves PayPal's SDK URLs from the local mock so tests never touch the network. */
async function routeMockSdk(context: BrowserContext): Promise<void> {
  const v5 = await readFile(path.join(root, "test-fixtures/mock-sdk/v5.js"), "utf8");
  const v6 = await readFile(path.join(root, "test-fixtures/mock-sdk/v6.js"), "utf8");
  await context.route(/^https:\/\/www\.(sandbox\.)?paypal\.com\/sdk\/js/, (route) =>
    route.fulfill({ contentType: "text/javascript", body: v5 }),
  );
  await context.route(/^https:\/\/www\.(sandbox\.)?paypal\.com\/web-sdk\/v6\/core/, (route) =>
    route.fulfill({ contentType: "text/javascript", body: v6 }),
  );
}

export async function launch(options: { extension: boolean }): Promise<Harness> {
  const server: Server = await startServer(0);
  const port = (server.address() as { port: number }).port;
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "ppi-e2e-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium",
    headless: true,
    args: options.extension ? [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`] : [],
  });
  await routeMockSdk(context);

  let worker: Worker | undefined;
  let extensionId: string | undefined;
  if (options.extension) {
    worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    extensionId = new URL(worker.url()).host;
  }
  return {
    context,
    baseUrl: `http://localhost:${port}`,
    extensionId,
    worker,
    async close() {
      await context.close();
      await new Promise((resolve) => server.close(resolve));
      await rm(userDataDir, { recursive: true, force: true });
    },
  };
}

/** The chrome.tabs id of a Playwright page (found by a temporary unique title, since URLs repeat). */
export async function tabIdOf(h: Harness, page: Page): Promise<number> {
  const marker = `ppi-tab-${Math.random().toString(36).slice(2)}`;
  const original = await page.title();
  await page.evaluate((m) => (document.title = m), marker);
  let id: number | undefined;
  await expect
    .poll(async () => {
      id = await h.worker!.evaluate(async (m) => (await chrome.tabs.query({})).find((t) => t.title === m)?.id, marker);
      return id;
    })
    .toBeDefined();
  await page.evaluate((t) => (document.title = t), original);
  return id!;
}

/**
 * Opens a fixture and turns the inspector on for it through the real popup UI
 * (which registers the content scripts and reloads the tab).
 */
export async function openInspected(h: Harness, fixture: string): Promise<{ page: Page; tabId: number }> {
  const page = await h.context.newPage();
  await page.goto(`${h.baseUrl}/${fixture}/`);
  const tabId = await tabIdOf(h, page);

  const popup = await h.context.newPage();
  await popup.goto(`chrome-extension://${h.extensionId}/popup.html?tabId=${tabId}`);
  const toggle = popup.locator("#enabled");
  // Wait until the popup has loaded and shown this tab's state: reading the switch earlier can see
  // "off" for a site that is on, and the click would then switch it off.
  await expect(popup.locator("#note")).not.toBeEmpty();
  if (!(await toggle.isChecked())) {
    const reloaded = page.waitForEvent("load");
    await popup.locator("#toggle-row").click();
    await reloaded;
  } else {
    await page.reload();
  }
  await popup.close();
  await page.bringToFront();
  return { page, tabId };
}

export async function openPanel(h: Harness, tabId: number): Promise<Page> {
  const panel = await h.context.newPage();
  await panel.goto(`chrome-extension://${h.extensionId}/panel.html?tabId=${tabId}`);
  return panel;
}

export interface PanelData {
  model: Model;
  issues: Issue[];
  staticResult: StaticResult | null;
}

export async function panelData(panel: Page): Promise<PanelData | null> {
  return panel.evaluate(() => {
    const p = (window as any).__ppi;
    // The panel publishes its state after its first render.
    if (!p) return null;
    return JSON.parse(JSON.stringify({ model: p.model, issues: p.issues, staticResult: p.staticResult }));
  });
}

/** Waits until the panel's model satisfies `predicate`, then returns everything it holds. */
export async function waitForPanel(panel: Page, predicate: (data: PanelData) => boolean, message = "panel state"): Promise<PanelData> {
  let last: PanelData | null = null;
  try {
    await expect
      .poll(
        async () => {
          last = await panelData(panel);
          return last !== null && predicate(last);
        },
        { message, timeout: 15_000 },
      )
      .toBe(true);
  } catch (err) {
    // Say what the panel did have, so a timeout can be diagnosed from the log.
    const d = last as PanelData | null;
    console.log(
      `waitForPanel timed out (${message}):`,
      JSON.stringify(d && { pageUrl: d.model.pageUrl, events: d.model.eventCount, loads: d.model.loads.length, components: d.model.components.map((c) => `${c.api}:${c.invocations.length}`), static: d.staticResult ? { findings: d.staticResult.findings.length, error: d.staticResult.error } : null }),
    );
    throw err;
  }
  return last!;
}

export async function fixtureLog(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as any).__fixtureLog ?? []);
}

/** Opens a fixture in a browser with no extension at all, for behaviour comparison. */
export async function openPlain(h: Harness, fixture: string): Promise<Page> {
  const page = await h.context.newPage();
  await page.goto(`${h.baseUrl}/${fixture}/`);
  return page;
}
