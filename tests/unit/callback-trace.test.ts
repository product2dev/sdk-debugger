import { describe, expect, it } from "vitest";
import { createTraces } from "../../src/analysis/callback-trace";
import { buildMarkdownReport } from "../../src/analysis/report";
import { Log, fn, visibleTarget } from "./helpers";

type Net = { method?: string; url: string; status?: number; error?: string; requestBody?: string; responseBody?: string };

function run(create: { outcome?: any; value?: any; error?: any; network?: Net[]; actions?: { path: string }[] }) {
  const log = new Log("https://shop.example.com/checkout");
  log.script("https://www.paypal.com/sdk/js?client-id=test");
  const id = log.component("Buttons", { createOrder: fn("()=>{}", "createOrder"), onApprove: fn("()=>{}", "onApprove") });
  log.render(id, visibleTarget("#pp"));
  log.callback(id, "createOrder", { outcome: "resolved", ...create });
  const model = log.model();
  return { model, trace: createTraces(model)[0] };
}
const levels = (t: { checks: { level: string; message: string }[] }) => t.checks.map((c) => c.level);
const text = (t: { checks: { message: string }[] }) => t.checks.map((c) => c.message).join("\n");

describe("createOrder trace", () => {
  it("lists the API calls made inside the callback, in order, with nothing to report when all is well", () => {
    const { trace } = run({ value: "ORDER-1", network: [{ method: "POST", url: "https://shop.example.com/api/orders", status: 201 }] });
    expect(trace.name).toBe("createOrder");
    expect(trace.requests).toHaveLength(1);
    expect(trace.requests[0]).toMatchObject({ host: "", path: "/api/orders", failed: false, directToPayPalApi: false });
    expect(trace.returned).toBe("ORDER-1");
    expect(trace.checks).toEqual([]);
  });

  it("flags a callback that does not return the ID as a string", () => {
    expect(text(run({ value: { $t: "undefined" } }).trace)).toContain("returned nothing (undefined)");
    expect(text(run({ value: { id: "ORDER-1", status: "CREATED" } }).trace)).toContain("returned an object");
    expect(levels(run({ value: "" }).trace)).toContain("error");
  });

  it("flags a failed request that the callback did not turn into an error", () => {
    const { trace } = run({ value: { $t: "undefined" }, network: [{ method: "POST", url: "https://shop.example.com/api/orders", status: 500 }] });
    expect(trace.requests[0].failed).toBe(true);
    expect(text(trace)).toContain("POST /api/orders returned 500, but createOrder did not throw");
    expect(levels(trace)).toEqual(["error", "warning"]);
  });

  it("reports a rejection together with the request that failed", () => {
    const { trace } = run({ outcome: "rejected", error: { name: "Error", message: "Request failed with status 422" }, network: [{ method: "POST", url: "/api/orders", status: 422 }] });
    expect(text(trace)).toContain("createOrder rejected: Request failed with status 422");
    expect(text(trace)).toContain("POST /api/orders returned 422.");
    expect(trace.returned).toBeUndefined();
  });

  it("pulls PayPal's error name, issue and debug_id out of a captured response, even when wrapped", () => {
    const body = JSON.stringify({ error: { name: "UNPROCESSABLE_ENTITY", message: "The requested action could not be performed.", debug_id: "f8a1c2d3e4b5a", details: [{ issue: "CURRENCY_NOT_SUPPORTED" }] } });
    const { trace } = run({ outcome: "rejected", error: { name: "Error", message: "bad" }, network: [{ method: "POST", url: "/api/orders", status: 422, responseBody: body }] });
    expect(trace.requests[0].apiError).toEqual({ name: "UNPROCESSABLE_ENTITY", message: "The requested action could not be performed.", debugId: "f8a1c2d3e4b5a", issues: ["CURRENCY_NOT_SUPPORTED"] });
    expect(text(trace)).toContain("UNPROCESSABLE_ENTITY — CURRENCY_NOT_SUPPORTED");
    expect(text(trace)).toContain("debug_id f8a1c2d3e4b5a");
    expect(trace.bodiesCaptured).toBe(true);
  });

  it("warns when the browser calls PayPal's REST API directly", () => {
    const { trace } = run({ value: "O1", network: [{ method: "POST", url: "https://api-m.sandbox.paypal.com/v2/checkout/orders", status: 201 }] });
    expect(trace.requests[0]).toMatchObject({ host: "api-m.sandbox.paypal.com", directToPayPalApi: true });
    expect(text(trace)).toContain("straight from the browser");
  });

  it("notes when nothing was requested, several requests were made, or the ID is not in the responses", () => {
    expect(text(run({ value: "O1" }).trace)).toContain("No request was seen during createOrder");
    expect(run({ value: "O1", actions: [{ path: "order.create" }] }).trace.checks).toEqual([]);
    const two = run({ value: "O1", network: [{ url: "/api/cart", status: 200, responseBody: '{"ok":true}' }, { method: "POST", url: "/api/orders", status: 201, responseBody: '{"id":"OTHER"}' }] }).trace;
    expect(text(two)).toContain("2 requests were made");
    expect(text(two)).toContain('The returned ID "O1" does not appear in any captured response');
  });

  it("is included in the exported report", () => {
    const { model } = run({ value: { $t: "undefined" }, network: [{ method: "POST", url: "https://shop.example.com/api/orders", status: 500 }] });
    const md = buildMarkdownReport({ model, issues: [], findings: [], redacted: true } as any);
    expect(md).toContain("API call inside createOrder:** `POST /api/orders` → 500");
    expect(md).toContain("returned nothing (undefined)");
  });
});
