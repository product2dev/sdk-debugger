import { expect, type Page } from "@playwright/test";

/**
 * What a shopper does on each fixture. The same script is run with and without the extension so
 * the two can be compared.
 */
export const scenarios: Record<string, (page: Page) => Promise<void>> = {
  async "v5-server"(page) {
    await expect(page.locator("#status")).toContainText("buttons rendered");
    await page.locator(".mock-paypal-button").click();
    await expect(page.locator("#status")).toContainText("order captured: COMPLETED");
  },
  async "v5-client-order"(page) {
    await expect(page.locator("#status")).toContainText("buttons rendered");
    await page.locator(".mock-paypal-button").click();
    await expect(page.locator("#status")).toContainText("captured MOCK-ORDER-1 for Test");
  },
  async "v5-cardfields-messages"(page) {
    await expect(page.locator("#status")).toContainText("checkout ready");
    await page.locator("#paypal-button-container .mock-paypal-button").click();
    await expect(page.locator("#status")).toContainText("captured: COMPLETED");
    await page.locator("#card-submit").click();
    await expect(page.locator("#status")).toContainText("card submitted");
  },
  async "v5-namespace"(page) {
    await expect(page.locator("#status")).toContainText("pay later button rendered");
    await page.locator(".mock-paypal-button").click();
    await expect(page.locator("#status")).toContainText("captured: COMPLETED");
  },
  async react(page) {
    await expect(page.locator("#status")).toHaveText("ready");
    await page.locator(".mock-paypal-button").click();
    await expect(page.locator("#status")).toHaveText("paid: COMPLETED");
  },
  async "v6-onetime"(page) {
    await expect(page.locator("#status")).toContainText("pay later eligible: PAYLATER");
    await page.locator("#paypal-button").click();
    await expect(page.locator("#status")).toContainText("session finished");
  },
  async "duplicate-sdk"(page) {
    await expect(page.locator("#status")).toContainText("buttons rendered");
    await page.locator(".mock-paypal-button").click();
    await expect(page.locator("#status")).toContainText("approved FIXTURE-ORDER");
  },
  async "spa-rerender"(page) {
    await expect(page.locator("#status")).toContainText("ready");
    await page.locator("#go-checkout").click();
    await page.locator("#go-cart").click();
    await expect(page.locator("#paypal-button-container .mock-paypal-button")).toHaveCount(3);
    await page.locator("#paypal-button-container .mock-paypal-button").first().click();
    await expect(page.locator("#status")).toContainText("approved FIXTURE-ORDER");
  },
  async "late-sdk"(page) {
    await expect(page.locator("#status")).toContainText("buttons rendered");
  },
  async "payment-switch"(page) {
    await expect(page.locator("#status")).toContainText("card fields rendered");
    await page.locator('input[value="paypal"]').check();
    await expect(page.locator("#status")).toContainText("paypal button rendered");
    await page.locator(".mock-paypal-button").click();
    await expect(page.locator("#status")).toContainText("order captured: COMPLETED");
  },
};

export const fixtureNames = Object.keys(scenarios);
