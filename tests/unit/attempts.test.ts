import { describe, expect, it } from "vitest";
import { describePayPalUrl } from "../../src/shared/paypal-url";
import { Log, fn, visibleTarget } from "./helpers";

function setup() {
  const log = new Log();
  log.script("https://www.paypal.com/sdk/js?client-id=test");
  const id = log.component("Buttons", {
    onClick: fn("()=>{}", "onClick"),
    createOrder: fn("()=>{}", "createOrder"),
    onShippingAddressChange: fn("()=>{}", "onShippingAddressChange"),
    onApprove: fn("()=>{}", "onApprove"),
    onCancel: fn("()=>{}", "onCancel"),
    onError: fn("()=>{}", "onError"),
  });
  log.render(id, visibleTarget("#pp"));
  return { log, id };
}
const win = (log: Log, windowId: number, phase: string, context?: string) => log.raw({ type: "checkout-window", windowId, phase, context } as any);
const page = (log: Log, phase: string, path?: string, extra: Record<string, unknown> = {}) =>
  log.raw({ type: "paypal-page", windowTabId: 77, phase, host: path ? "www.paypal.com" : undefined, path, isTop: false, pt: -1, frameId: -1, ...extra } as any);

describe("checkout attempts", () => {
  it("follows an approved checkout from click to capture", () => {
    const { log, id } = setup();
    log.callback(id, "onClick", { outcome: "returned" });
    win(log, 900, "open", "popup");
    log.callback(id, "createOrder", { outcome: "resolved", value: "ORDER-1", network: [{ method: "POST", url: "https://shop.example.com/api/orders", status: 201 }] });
    log.callback(id, "onShippingAddressChange", { outcome: "resolved" });
    win(log, 900, "close");
    log.callback(id, "onApprove", { args: [{ orderID: "ORDER-1" }], outcome: "resolved" });
    const model = log.model();
    expect(model.attempts).toHaveLength(1);
    const [a] = model.attempts;
    expect(a).toMatchObject({ id: 1, outcome: "approved", orderId: "ORDER-1", componentLabel: "Buttons #1", furthest: "The buyer approved the payment." });
    expect(a.click?.name).toBe("onClick");
    expect(a.window).toMatchObject({ context: "popup" });
    expect(a.window!.closeT).toBeGreaterThan(a.window!.openT);
    expect(a.shipping).toHaveLength(1);
    expect(model.timeline.map((t) => t.title)).toEqual(expect.arrayContaining(["PayPal checkout window opened", "PayPal checkout window closed"]));
  });

  it("tells a cancel, an error, an abandoned window and a failed order apart", () => {
    const { log, id } = setup();
    // 1: cancelled at login (no shipping callback)
    log.callback(id, "createOrder", { outcome: "resolved", value: "O1" });
    win(log, 901, "open", "popup");
    win(log, 901, "close");
    log.callback(id, "onCancel", { outcome: "returned" });
    // 2: cancelled after reaching review
    log.callback(id, "createOrder", { outcome: "resolved", value: "O2" });
    win(log, 902, "open", "popup");
    log.callback(id, "onShippingAddressChange", { outcome: "resolved" });
    win(log, 902, "close");
    log.callback(id, "onCancel", { outcome: "returned" });
    // 3: cancel followed by an SDK error
    log.callback(id, "createOrder", { outcome: "resolved", value: "O3" });
    log.callback(id, "onCancel", { outcome: "returned" });
    log.callback(id, "onError", { args: [{ $t: "error", name: "Error", message: "INVALID_RESOURCE_ID" }], outcome: "returned" });
    // 4: createOrder fails
    log.callback(id, "createOrder", { outcome: "rejected", error: { name: "Error", message: "500 from /api/orders" } });
    // 5: window closes with no callback at all
    log.callback(id, "createOrder", { outcome: "resolved", value: "O5" });
    win(log, 905, "open", "iframe");
    win(log, 905, "close");
    // 6: still open
    log.callback(id, "createOrder", { outcome: "resolved", value: "O6" });
    win(log, 906, "open", "popup");
    const attempts = log.model().attempts;
    expect(attempts.map((a) => a.outcome)).toEqual(["cancelled", "cancelled", "error", "create-failed", "abandoned", "in-progress"]);
    expect(attempts[0].furthest).toContain("did not get past login");
    expect(attempts[1].furthest).toContain("reached the review step");
    expect(attempts[3].furthest).toContain("could not be created");
    expect(attempts[3].orderId).toBeUndefined();
    expect(attempts[4].window!.context).toBe("iframe");
    expect(attempts.map((a) => a.orderId)).toEqual(["O1", "O2", "O3", undefined, "O5", "O6"]);
  });

  it("an onClick that rejects stops the attempt before an order is created", () => {
    const { log, id } = setup();
    log.callback(id, "onClick", { outcome: "returned", actions: [{ path: "reject" }] });
    log.callback(id, "onClick", { outcome: "returned" });
    log.callback(id, "createOrder", { outcome: "resolved", value: "O1" });
    expect(log.model().attempts.map((a) => a.outcome)).toEqual(["stopped-by-page", "in-progress"]);
  });

  it("places PayPal's pages on the attempt and names the page the buyer dropped off on", () => {
    const { log, id } = setup();
    // The popup opens at the click, a moment before createOrder is called.
    page(log, "opened");
    page(log, "navigated", "/checkoutnow");
    log.callback(id, "createOrder", { outcome: "resolved", value: "O1" });
    page(log, "navigated", "/signin");
    page(log, "navigated", "/checkoutweb/genericError", { errorCode: "DEFAULT" });
    page(log, "closed");
    log.callback(id, "onCancel", { outcome: "returned" });
    const model = log.model();
    const [a] = model.attempts;
    expect(a.pages.filter((p) => p.phase === "navigated").map((p) => p.path)).toEqual(["/checkoutnow", "/signin", "/checkoutweb/genericError"]);
    expect(a.furthest).toBe("Last PayPal page: /checkoutweb/genericError (error code DEFAULT).");
    expect(a.outcome).toBe("cancelled");
    expect(model.timeline.find((t) => t.title.includes("genericError"))).toMatchObject({ kind: "paypal-page", level: "error" });
    // These events come from the service worker and must not move the page-load start.
    expect(model.pageStartKnown).toBe(true);
  });
});

describe("when the checkout window opened", () => {
  const opened = (log: Log, windowTabId: number) => log.raw({ type: "window-opened", windowTabId, isTop: false, pt: -1, frameId: -1 } as any);
  const openItem = (log: Log) => log.model().timeline.find((t) => t.title === "PayPal checkout window opened")!;

  it("uses the moment the popup was created, not the later overlay", () => {
    const { log, id } = setup();
    opened(log, 77);
    const createdT = log.now;
    log.callback(id, "createOrder", { outcome: "resolved", value: "O1" });
    log.advance(4_000);
    win(log, 900, "open", "popup");
    const overlayT = log.now;
    log.advance(3_000);
    win(log, 900, "close");
    const model = log.model();
    const w = model.attempts[0].window!;
    expect(w).toMatchObject({ openT: createdT, overlayT });
    const item = openItem(log);
    expect(item.t).toBe(createdT);
    expect(item.detail).toBe(`shown as a popup — PayPal's overlay appeared on the page ${overlayT - createdT} ms later`);
    expect(model.timeline.find((t) => t.title === "PayPal checkout window closed")!.durationMs).toBe(w.closeT! - createdT);
    expect(model.pageStartKnown).toBe(true);
  });

  it("prefers the window whose PayPal pages were followed", () => {
    const { log, id } = setup();
    log.callback(id, "createOrder", { outcome: "resolved", value: "O1" });
    opened(log, 50); // some other window the page opened
    opened(log, 77);
    const createdT = log.now;
    page(log, "navigated", "/checkoutnow");
    win(log, 900, "open", "popup");
    expect(log.model().attempts[0].window!.openT).toBe(createdT);
  });

  it("keeps the overlay's time when no window was reported, for an in-page overlay, or for a window opened long before", () => {
    const none = setup();
    none.log.callback(none.id, "createOrder", { outcome: "resolved", value: "O1" });
    win(none.log, 900, "open", "popup");
    expect(openItem(none.log)).toMatchObject({ t: none.log.now, detail: "shown as a popup" });

    const inPage = setup();
    opened(inPage.log, 77);
    inPage.log.callback(inPage.id, "createOrder", { outcome: "resolved", value: "O1" });
    inPage.log.advance(1_000);
    win(inPage.log, 900, "open", "iframe");
    expect(openItem(inPage.log).t).toBe(inPage.log.now);

    const stale = setup();
    opened(stale.log, 77);
    stale.log.advance(30_000);
    stale.log.callback(stale.id, "createOrder", { outcome: "resolved", value: "O1" });
    win(stale.log, 900, "open", "popup");
    expect(openItem(stale.log).t).toBe(stale.log.now);
  });

  it("gives each attempt its own window", () => {
    const { log, id } = setup();
    const times: number[] = [];
    for (const [tab, overlay] of [[77, 900], [78, 901]] as const) {
      opened(log, tab);
      times.push(log.now);
      log.callback(id, "createOrder", { outcome: "resolved", value: `O${tab}` });
      log.advance(1_000);
      win(log, overlay, "open", "popup");
      win(log, overlay, "close");
      log.callback(id, "onCancel", { outcome: "returned" });
      log.advance(5_000);
    }
    expect(log.model().attempts.map((a) => a.window!.openT)).toEqual(times);
  });
});

describe("describePayPalUrl", () => {
  it("keeps the host and path and drops everything else", () => {
    expect(describePayPalUrl("https://www.paypal.com/checkoutnow?token=EC-123ABC&atomic-event-state=eyJkb21haW4i#frag")).toEqual({ host: "www.paypal.com", path: "/checkoutnow" });
    expect(describePayPalUrl("https://www.sandbox.paypal.com/signin?returnUri=x&email=a@b.c")).toEqual({ host: "www.sandbox.paypal.com", path: "/signin" });
  });

  it("replaces identifiers inside the path", () => {
    expect(describePayPalUrl("https://www.paypal.com/checkoutweb/order/5O190127TN364715T/review")!.path).toBe("/checkoutweb/order/:id/review");
  });

  it("decodes the code of the generic error page only", () => {
    expect(describePayPalUrl("https://www.paypal.com/checkoutweb/genericError?code=REVGQVVMVA%3D%3D&atomic-event-state=abc")).toEqual({ host: "www.paypal.com", path: "/checkoutweb/genericError", errorCode: "DEFAULT" });
    expect(describePayPalUrl("https://www.paypal.com/checkoutnow?code=REVGQVVMVA%3D%3D")!.errorCode).toBeUndefined();
    expect(describePayPalUrl("https://www.paypal.com/genericError?code=" + btoa("jane@example.com"))!.errorCode).toBeUndefined();
  });

  it("ignores anything that is not PayPal over https", () => {
    expect(describePayPalUrl("https://paypal.com.evil.example/checkoutnow")).toBeNull();
    expect(describePayPalUrl("http://www.paypal.com/checkoutnow")).toBeNull();
    expect(describePayPalUrl("about:blank")).toBeNull();
  });
});
