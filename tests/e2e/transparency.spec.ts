import { test, expect, type Page } from "@playwright/test";
import { launch, openInspected, type Harness } from "./helpers";
import { fixtureNames, scenarios } from "./scenarios";

/**
 * The merchant's checkout must behave identically with the inspector running. Each fixture's
 * scenario is run in a browser without the extension and in one with it enabled, and everything
 * observable from the page is compared.
 */

let plain: Harness;
let inspected: Harness;
test.beforeAll(async () => {
  plain = await launch({ extension: false });
  inspected = await launch({ extension: true });
});
test.afterAll(async () => {
  await plain.close();
  await inspected.close();
});

interface Observation {
  log: string[];
  status: string;
  console: string[];
  pageErrors: string[];
  apiRequests: string[];
  sdk: unknown;
  probes: unknown;
}

const normalize = (text: string) => text.replace(/localhost:\d+/g, "localhost").replace(/FIXTURE-ORDER-\d+/g, "FIXTURE-ORDER-N");

function watch(page: Page) {
  const record = { console: [] as string[], pageErrors: [] as string[], apiRequests: [] as string[] };
  page.on("console", (m) => record.console.push(normalize(`${m.type()}: ${m.text()}`)));
  page.on("pageerror", (e) => record.pageErrors.push(normalize(e.message)));
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname.startsWith("/api/")) record.apiRequests.push(normalize(`${r.method()} ${url.pathname} ${r.postData() ?? ""}`));
  });
  return record;
}

async function observe(page: Page, record: ReturnType<typeof watch>): Promise<Observation> {
  const fromPage = await page.evaluate(() => {
    const w = window as any;
    const mock = w.__mockPayPalSDK ?? {};
    const namespaces = ["paypal", "acme-pay"].filter((n) => w[n]);
    return {
      log: w.__fixtureLog ?? [],
      status: document.getElementById("status")?.textContent ?? "",
      sdk: {
        loads: mock.loads,
        instances: mock.instances?.length,
        orders: mock.orders,
        warnings: mock.warnings,
        sessions: mock.sessions,
      },
      probes: {
        namespaces: namespaces.map((n) => [n, Object.keys(w[n]).sort(), w[n].version]),
        buttons: namespaces.map((n) => (w[n].Buttons ? [w[n].Buttons.name, w[n].Buttons.length, Object.keys(w[n].Buttons).sort(), typeof w[n].Buttons.driver] : null)),
        fetchName: w.fetch.name,
        fetchLength: w.fetch.length,
        xhrOpen: [XMLHttpRequest.prototype.open.name, XMLHttpRequest.prototype.open.length],
        xhrSend: [XMLHttpRequest.prototype.send.name, XMLHttpRequest.prototype.send.length],
        mockButtons: document.querySelectorAll(".mock-paypal-button").length,
        scripts: Array.from(document.scripts).map((s) => (s.src ? new URL(s.src).pathname + new URL(s.src).search : "inline")),
      },
    };
  });
  return {
    ...record,
    log: fromPage.log.map(normalize),
    status: normalize(fromPage.status),
    sdk: JSON.parse(normalize(JSON.stringify(fromPage.sdk))),
    probes: fromPage.probes,
  };
}

for (const fixture of fixtureNames) {
  test(`${fixture}: page behaves the same with the inspector enabled`, async () => {
    const plainPage = await plain.context.newPage();
    const plainRecord = watch(plainPage);
    await plainPage.goto(`${plain.baseUrl}/${fixture}/`);
    await scenarios[fixture](plainPage);
    await plainPage.waitForTimeout(150);
    const expected = await observe(plainPage, plainRecord);

    const { page } = await openInspected(inspected, fixture);
    const record = watch(page);
    await page.reload();
    expect(await page.evaluate(() => (window as any).__ppi_installed__)).toBe(true);
    await scenarios[fixture](page);
    await page.waitForTimeout(150);
    const actual = await observe(page, record);

    expect(expected.log.length).toBeGreaterThan(0);
    expect(actual).toEqual(expected);
  });
}

test("unhandled rejections and thrown errors still surface exactly as before", async () => {
  // Runs as an inline script of the page, the way merchant code would. (Chrome does not report
  // rejections of promises created by cross-origin scripts, so the chains are made here.)
  const probeSource = `
    window.__probe = function () {
      return new Promise(function (resolve) {
        var seen = [];
        window.addEventListener("unhandledrejection", function (e) {
          seen.push("unhandledrejection: " + (e.reason && e.reason.message));
          e.preventDefault();
        });
        // render() into a missing container, never caught
        paypal.Buttons({}).render("#no-such-container").then(function () { seen.push("rendered?!"); });
        // a failing request inside a promise chain, never caught
        fetch("/api/fail").then(function (r) { if (!r.ok) throw new Error("request failed " + r.status); });
        // a request that cannot connect, never caught
        fetch("http://localhost:1/unreachable").then(function () { seen.push("connected?!"); });
        // a callback that throws synchronously
        try {
          paypal.Buttons({ onClick: function () { throw new Error("merchant onClick bug"); } }).__click();
        } catch (err) {
          seen.push("threw: " + err.message);
        }
        setTimeout(function () { resolve(seen.sort()); }, 600);
      });
    };`;

  const plainPage = await plain.context.newPage();
  await plainPage.goto(`${plain.baseUrl}/v5-server/`);
  await plainPage.addScriptTag({ content: probeSource });
  const expected = await plainPage.evaluate(() => (window as any).__probe());

  const { page } = await openInspected(inspected, "v5-server");
  await page.addScriptTag({ content: probeSource });
  const actual = await page.evaluate(() => (window as any).__probe());

  // (Chrome mutes the render() rejection in both cases, because it originates in a cross-origin
  // script; what matters is that the two runs agree.)
  expect(expected).toEqual(expect.arrayContaining(["unhandledrejection: Failed to fetch", "unhandledrejection: request failed 500"]));
  expect(actual).toEqual(expected);
});
