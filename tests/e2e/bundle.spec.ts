import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";
import { launch, openInspected, openPanel, tabIdOf, waitForPanel, type Harness } from "./helpers";
import { scenarios } from "./scenarios";
import type { Har } from "../../src/har/build";

/**
 * The debug bundle: one recording from the popup gives a .zip with the inspector's capture and the
 * network log of the same page load.
 */

let h: Harness;
test.beforeAll(async () => {
  h = await launch({ extension: true });
});
test.afterAll(async () => {
  await h.close();
});

/** The files of a .zip, read from the directory at its end. */
async function unzip(path: string): Promise<Record<string, string>> {
  const bytes = await readFile(path);
  const end = bytes.length - 22;
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    const packedSize = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const offset = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const start = offset + 30 + bytes.readUInt16LE(offset + 26) + bytes.readUInt16LE(offset + 28);
    out[name] = inflateRawSync(bytes.subarray(start, start + packedSize)).toString("utf8");
    at += 46 + nameLength;
  }
  return out;
}

test("records a checkout from the popup and downloads everything as one bundle", async () => {
  const page = await h.context.newPage();
  await page.goto(`${h.baseUrl}/v5-server/`);
  await expect(page.locator("#status")).toContainText("buttons rendered");
  await page.evaluate(() => (document.cookie = "sid=supersecret123; path=/"));
  const tabId = await tabIdOf(h, page);

  const popup = await h.context.newPage();
  await popup.goto(`chrome-extension://${h.extensionId}/popup.html?tabId=${tabId}`);
  const button = popup.locator("#record-btn");
  await expect(button).toBeEnabled();
  await expect(button).toHaveText("Record debug bundle");
  await expect(popup.locator("#enabled")).not.toBeChecked();

  // One click, one reload: the inspector is switched on for the site and the recording starts.
  const reloaded = page.waitForEvent("load");
  await button.click();
  await reloaded;
  await expect(button).toHaveText("Stop & download");
  await expect(popup.locator("#har-only")).toBeHidden();
  await expect(popup.locator("#enabled")).toBeChecked();
  expect(await page.evaluate(() => (window as any).__ppi_installed__ === true)).toBe(true);

  // The buyer pays, and the shop then moves on to another page, as a "thank you" page would.
  await scenarios["v5-server"](page);
  await page.goto(`${h.baseUrl}/v6-onetime/?token=EC-SECRET123`);
  await expect(page.locator("#status")).toContainText("pay later eligible");

  const downloading = popup.waitForEvent("download");
  await button.click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^paypal-debug-localhost-\d{8}-\d{6}\.zip$/);
  const files = await unzip(await download.path());
  expect(Object.keys(files)).toEqual(["manifest.json", "report.md", "capture.json", "network.har"]);

  const manifest = JSON.parse(files["manifest.json"]);
  expect(manifest).toMatchObject({ bundleFormat: 1, redacted: true, recording: { ended: "stopped" } });
  expect(manifest.tool).toContain("PayPal Integration Inspector");
  expect(manifest.pages).toHaveLength(2);
  expect(manifest.pages[0]).toMatchObject({ index: 1, url: `${h.baseUrl}/v5-server/`, paypalDetected: true });
  expect(manifest.pages[1]).toMatchObject({ index: 2, paypalDetected: true });
  expect(manifest.network).toMatchObject({ source: "recording", responseBodies: true });

  // The page the checkout ran on is kept although the tab has left it.
  const capture = JSON.parse(files["capture.json"]);
  expect(capture.pages).toHaveLength(2);
  const [checkout, next] = capture.pages;
  const buttons = checkout.report.components.find((c: any) => c.api === "Buttons");
  expect(buttons.invocations.map((i: any) => i.name)).toEqual(["createOrder", "onApprove"]);
  expect(buttons.callbacks.find((c: any) => c.name === "createOrder").prettySource).toContain("/api/orders");
  expect(checkout.events.some((e: any) => e.type === "callback-start" && e.name === "createOrder")).toBe(true);
  expect(checkout.report.checkoutAttempts).toHaveLength(1);
  // Code analysis ran for both: the call site of the page the tab left, and the scripts of the one it is on.
  expect(checkout.report.staticFindings.length).toBeGreaterThan(0);
  expect(next.report.staticFindings.length).toBeGreaterThan(0);
  expect(next.report.sdkLoads[0].generation).toBe("v6");

  const report = files["report.md"];
  expect(report).toContain("# Pages in this recording");
  expect(report).toContain("_Page 1 of 2_");
  expect(report).toContain("_Page 2 of 2_");
  expect(report).toContain("createOrder");

  // The network log covers the same load, from its first request, and names the callbacks.
  const har = JSON.parse(files["network.har"]) as Har;
  const urls = har.log.entries.map((e) => e.request.url);
  expect(urls[0]).toBe(`${h.baseUrl}/v5-server/`);
  const create = har.log.entries.find((e) => e.request.method === "POST" && e.request.url === `${h.baseUrl}/api/orders`)!;
  expect(create._paypalInspector).toMatchObject({ callback: "createOrder", page: 1, component: buttons.id });
  expect(create.response.content.text).toContain("id");
  const captureCall = har.log.entries.find((e) => /\/api\/orders\/.+\/capture$/.test(e.request.url))!;
  expect(captureCall._paypalInspector).toMatchObject({ callback: "onApprove", page: 1 });
  const linked = har.log.entries.filter((e) => e._paypalInspector);
  expect(linked.filter((e) => e._paypalInspector!.page === 1)).toHaveLength(2);
  expect(linked).toHaveLength(manifest.network.linkedToCallbacks);

  // One redaction setting for every file.
  const everything = Object.values(files).join("\n");
  expect(everything).not.toContain("supersecret123");
  expect(everything).not.toContain("EC-SECRET123");
  await expect(popup.locator("#har-note")).toContainText(/Saved to your Downloads folder as paypal-debug-.*\.zip/);

  // Afterwards the network log alone can still be saved, and the bundle again without redaction.
  await expect(button).toHaveText("Download debug bundle");
  const harOnly = popup.waitForEvent("download");
  await popup.locator("#har-only").click();
  expect((await harOnly).suggestedFilename()).toMatch(/^network-log-localhost-.*\.har$/);

  await popup.locator("#har-redact").uncheck();
  const again = popup.waitForEvent("download");
  await button.click();
  const rawFiles = await unzip(await (await again).path());
  expect(JSON.parse(rawFiles["manifest.json"]).redacted).toBe(false);
  expect(rawFiles["network.har"]).toContain("supersecret123");
  expect(rawFiles["capture.json"]).toContain("EC-SECRET123");
  await expect(popup.locator("#har-note")).toContainText("share it with care");
  await popup.close();
  await page.close();
});

test("the panel exports a bundle of what it shows", async () => {
  const { page, tabId } = await openInspected(h, "v5-server");
  await scenarios["v5-server"](page);
  const panel = await openPanel(h, tabId);
  await waitForPanel(panel, (d) => d.staticResult !== null && d.model.components[0]?.invocations.length >= 2);

  await panel.getByTestId("export-menu").click();
  const downloading = panel.waitForEvent("download");
  await panel.getByTestId("download-bundle").click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^paypal-debug-localhost-\d{8}-\d{6}\.zip$/);
  const files = await unzip(await download.path());
  // Outside DevTools the panel has no network log to add, and the bundle says so.
  expect(Object.keys(files)).toEqual(["manifest.json", "report.md", "capture.json"]);
  expect(JSON.parse(files["manifest.json"]).notes.join(" ")).toContain("No network log");
  const capture = JSON.parse(files["capture.json"]);
  expect(capture.pages[0].report.components[0].invocations).toHaveLength(2);
  expect(capture.pages[0].events.length).toBeGreaterThan(5);
  expect(files["report.md"]).toContain("# PayPal integration report");
  await panel.close();
  await page.close();
});
