import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { launch, tabIdOf, type Harness } from "./helpers";
import type { Har } from "../../src/har/build";

/**
 * The one-click network log: record from the popup, stop, and get a HAR file as a download.
 */

let h: Harness;
test.beforeAll(async () => {
  h = await launch({ extension: true });
});
test.afterAll(async () => {
  await h.close();
});

test("records a page from the popup and downloads a redacted HAR file", async () => {
  const page = await h.context.newPage();
  await page.goto(`${h.baseUrl}/v5-server/`);
  await expect(page.locator("#status")).toContainText("buttons rendered");
  await page.evaluate(() => (document.cookie = "sid=supersecret123; path=/"));
  const tabId = await tabIdOf(h, page);
  const badge = () => h.worker!.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);

  const popup = await h.context.newPage();
  await popup.goto(`chrome-extension://${h.extensionId}/popup.html?tabId=${tabId}`);
  const button = popup.locator("#record-btn");
  const harOnly = popup.locator("#har-only");
  await expect(harOnly).toBeEnabled();
  await expect(harOnly).toHaveText("Record the network log only (.har)");
  await expect(popup.locator("#har-redact")).toBeChecked();

  // Recording reloads the page, without the inspector being enabled for the site.
  const reloaded = page.waitForEvent("load");
  await harOnly.click();
  await reloaded;
  await expect(harOnly).toBeHidden();
  await expect(button).toHaveText("Stop & download");
  await expect(page.locator("#status")).toContainText("buttons rendered");
  await expect(popup.locator("#har-note")).toContainText(/Recording… [1-9]\d* requests/);
  await expect.poll(badge).toBe("REC");
  expect(await page.evaluate(() => (window as any).__ppi_installed__ === true)).toBe(false);

  const downloading = popup.waitForEvent("download");
  await button.click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^network-log-localhost-\d{8}-\d{6}\.har$/);
  const text = await readFile(await download.path(), "utf8");
  const har = JSON.parse(text) as Har;

  expect(har.log.version).toBe("1.2");
  expect(har.log.creator.name).toContain("PayPal Integration Inspector");
  expect(har.log.pages).toHaveLength(1);
  const urls = har.log.entries.map((e) => e.request.url);
  expect(urls[0]).toBe(`${h.baseUrl}/v5-server/`);
  expect(urls.some((u) => u.includes("paypal.com/sdk/js"))).toBe(true);
  const doc = har.log.entries[0];
  expect(doc.response.status).toBe(200);
  expect(doc.response.content.text).toContain("<html");
  expect(doc.pageref).toBe(har.log.pages[0].id);
  expect(doc.time).toBeGreaterThan(0);

  // Redacted by default: the cookie's name is there, its value is not.
  expect(doc.request.headers.find((x) => x.name.toLowerCase() === "cookie")?.value).toContain("sid=[redacted]");
  expect(text).not.toContain("supersecret123");

  // Afterwards: the debugger is detached, the file can be saved again, raw on request.
  await expect(button).toHaveText("Download network log");
  await expect(popup.locator("#har-note")).toContainText("Saved to your Downloads folder");
  expect(await badge()).not.toBe("REC");
  // (Attaching again only works if the extension let go of the tab; Playwright's own session does not count.)
  const reattach = (id: number) =>
    chrome.debugger.attach({ tabId: id }, "1.3").then(
      () => chrome.debugger.detach({ tabId: id }).then(() => "was detached"),
      (e) => String(e),
    );
  expect(await h.worker!.evaluate(reattach, tabId)).toBe("was detached");

  await popup.locator("#har-redact").uncheck();
  const again = popup.waitForEvent("download");
  await button.click();
  const rawText = await readFile(await (await again).path(), "utf8");
  expect(rawText).toContain("supersecret123");
  await expect(popup.locator("#har-note")).toContainText("share it with care");
  await popup.close();
  await page.close();
});

test("the recording includes frames from other sites and windows the page opens", async () => {
  const page = await h.context.newPage();
  await page.goto(`${h.baseUrl}/iframe-cross-site/`);
  const tabId = await tabIdOf(h, page);
  const popup = await h.context.newPage();
  await popup.goto(`chrome-extension://${h.extensionId}/popup.html?tabId=${tabId}`);
  const button = popup.locator("#record-btn");
  await expect(popup.locator("#har-only")).toBeEnabled();

  const reloaded = page.waitForEvent("load");
  await popup.locator("#har-only").click();
  await reloaded;
  const otherOrigin = h.baseUrl.replace("localhost", "127.0.0.1");
  await expect(page.frameLocator("#checkout-frame").locator("#status")).toContainText("buttons rendered");

  // A window opened by the page (as PayPal's checkout window is) joins the recording.
  const opened = page.waitForEvent("popup");
  await page.evaluate((url) => void window.open(url, "_blank", "popup,width=400,height=400"), `${h.baseUrl}/v6-onetime/`);
  const child = await opened;
  await child.waitForLoadState("load");
  await child.evaluate(() => fetch("/v6-onetime/?from-opened-window=1").then((r) => r.text()));

  const downloading = popup.waitForEvent("download");
  await button.click();
  const har = JSON.parse(await readFile(await (await downloading).path(), "utf8")) as Har;
  const urls = har.log.entries.map((e) => e.request.url);
  expect(urls).toContain(`${h.baseUrl}/iframe-cross-site/`);
  expect(urls).toContain(`${otherOrigin}/v5-server/`);
  expect(urls).toContain(`${h.baseUrl}/v6-onetime/?from-opened-window=1`);
  const frameDoc = har.log.entries.find((e) => e.request.url === `${otherOrigin}/v5-server/`)!;
  expect(frameDoc.response.content.text).toContain("<html");
  // The frame belongs to the page it is in; the opened window is a page of its own.
  expect(frameDoc.pageref).toBe(har.log.entries[0].pageref);
  expect(har.log.entries.find((e) => e.request.url.endsWith("from-opened-window=1"))!.pageref).not.toBe(har.log.entries[0].pageref);
  await child.close();
  await popup.close();
  await page.close();
});
