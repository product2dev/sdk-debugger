import { test, expect } from "@playwright/test";
import { launch, openInspected, openPanel, waitForPanel, type Harness } from "./helpers";

// Not an assertion test: renders the panel for a fixture and saves screenshots for review.
// Run with: SHOTS=<dir> FIXTURE=<name> npx playwright test tests/e2e/shots.spec.ts
const dir = process.env.SHOTS;
test.skip(!dir, "set SHOTS=<dir> to produce screenshots");

let h: Harness;
test.beforeAll(async () => {
  h = await launch({ extension: true });
});
test.afterAll(async () => {
  await h.close();
});

test("screenshots", async () => {
  const fixture = process.env.FIXTURE || "v5-server";
  const { page, tabId } = await openInspected(h, fixture);
  await page.waitForTimeout(800);
  const button = page.locator(".mock-paypal-button, paypal-button").first();
  if (await button.count()) await button.click();
  await page.waitForTimeout(800);
  const panel = await openPanel(h, tabId);
  await panel.setViewportSize({ width: 1100, height: Number(process.env.SHOT_HEIGHT) || 900 });
  await waitForPanel(panel, (d) => d.model.detected && d.staticResult !== null);
  for (const tab of ["summary", "sdk", "components", "timeline", "code", "issues"]) {
    await panel.getByTestId(`tabbtn-${tab}`).click();
    await panel.waitForTimeout(400);
    await panel.screenshot({ path: `${dir}/${fixture}-${tab}.png`, fullPage: false });
    if (tab === "code" && (await panel.locator(".ann-param").count())) {
      await panel.locator(".ann-param").first().hover();
      await panel.waitForTimeout(200);
      await panel.screenshot({ path: `${dir}/${fixture}-code-hover.png`, fullPage: false });
    }
  }
  const popup = await h.context.newPage();
  await popup.setViewportSize({ width: 340, height: 330 });
  await popup.goto(`chrome-extension://${h.extensionId}/popup.html?tabId=${tabId}`);
  await popup.waitForTimeout(500);
  await popup.screenshot({ path: `${dir}/${fixture}-popup.png` });
  expect(true).toBe(true);
});
