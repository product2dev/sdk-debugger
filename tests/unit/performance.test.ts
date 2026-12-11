import { describe, expect, it } from "vitest";
import { buildJsonReport, buildMarkdownReport } from "../../src/analysis/report";
import type { PageMilestone } from "../../src/shared/events";
import { Log, SDK, fn, visibleTarget } from "./helpers";

const T0 = 1_700_000_000_000;
const SRC = `${SDK}?components=buttons&currency=USD&intent=authorize&client-id=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789`;
const STACK = [
  { fn: "loadScript", url: "https://shop.example.com/static/checkout.chunk.js", line: 1, col: 4100 },
  { fn: "useEffect", url: "https://shop.example.com/static/checkout.chunk.js", line: 1, col: 9800 },
];

interface Page {
  /** ms after the page started at which each thing happened */
  inserted?: number;
  insertedBy?: "parser" | "dynamic" | "existing";
  milestones?: Partial<Record<PageMilestone, number>>;
  script?: Record<string, unknown>;
  attrs?: Record<string, string>;
  render?: boolean;
}

/** A basket page shaped like the trace this feature was built for: the SDK arrives 4.6 s in. */
function page(opts: Page = {}): Log {
  const log = new Log("https://shop.example.com/basket");
  const at = (ms: number, event: Record<string, unknown>) => log.raw({ ...event, t: T0 + ms, pt: ms } as any);
  const inserted = opts.inserted ?? 4646;
  for (const [milestone, ms] of Object.entries(opts.milestones ?? { "response-start": 180, "first-contentful-paint": 900, "dom-content-loaded": 1200 })) {
    at(ms, { type: "page-timing", milestone });
  }
  at(inserted, { type: "sdk-script", scriptId: 1, src: SRC, attrs: opts.attrs ?? {}, insertedBy: opts.insertedBy ?? "dynamic", async: true, defer: false, inHead: true, stack: STACK, softNavigation: false, afterInteraction: false, ...opts.script });
  at(inserted + 94, { type: "sdk-script-loaded", scriptId: 1, ok: true, durationMs: 94, fetchStartPt: inserted, responseEndPt: inserted + 86 });
  at(inserted + 95, { type: "sdk-global", namespace: "paypal", generation: "v5", version: "5.0.585", keys: ["Buttons"] });
  if (opts.render !== false) {
    const config = { createOrder: fn("()=>1"), onApprove: fn("()=>1"), onCancel: fn("()=>1"), onError: fn("()=>1") };
    at(inserted + 95, { type: "component-create", componentId: 10, api: "Buttons", generation: "v5", namespace: "paypal", config, stack: [] });
    at(inserted + 98, { type: "component-method", callId: 11, componentId: 10, method: "render", args: [], target: visibleTarget("#paypal-1"), stack: [] });
    at(inserted + 115, { type: "component-create", componentId: 20, api: "Buttons", generation: "v5", namespace: "paypal", config, stack: [] });
    at(inserted + 116, { type: "component-method", callId: 21, componentId: 20, method: "render", args: [], target: visibleTarget("#paypal-2", 2), stack: [] });
    at(inserted + 570, { type: "component-method-result", callId: 21, componentId: 20, method: "render", outcome: "resolved", durationMs: 454 });
    at(inserted + 612, { type: "component-method-result", callId: 11, componentId: 10, method: "render", outcome: "resolved", durationMs: 514 });
  }
  return log;
}

describe("page milestones", () => {
  it("are placed on the timeline at the time they happened", () => {
    const model = page({ milestones: { "response-start": 180, "first-contentful-paint": 900, "dom-content-loaded": 1200, load: 2500 } }).model();
    expect(model.page.firstContentfulPaintT).toBe(T0 + 900);
    const titles = model.timeline.filter((i) => i.kind === "page").map((i) => `${i.offsetMs} ${i.title}`);
    expect(titles).toEqual([
      "0 Page started loading",
      "180 First byte of the page received",
      "900 First contentful paint",
      "1200 DOMContentLoaded",
      "2500 Page load event",
    ]);
  });

  it("keep only the last largest contentful paint", () => {
    const log = page();
    log.raw({ type: "page-timing", milestone: "largest-contentful-paint", t: T0 + 950, pt: 950 } as any);
    log.raw({ type: "page-timing", milestone: "largest-contentful-paint", t: T0 + 2100, pt: 2100 } as any);
    const model = log.model();
    expect(model.page.largestContentfulPaintT).toBe(T0 + 2100);
    expect(model.timeline.filter((i) => i.title === "Largest contentful paint")).toHaveLength(1);
  });

  it("do not make a page without an SDK look detected", () => {
    const log = new Log();
    log.raw({ type: "page-timing", milestone: "dom-content-loaded", t: T0 + 300, pt: 300 } as any);
    expect(log.model().detected).toBe(false);
    expect(log.lint()).toEqual([]);
  });
});

describe("time to first button", () => {
  it("splits the wait into consecutive phases that add up", () => {
    const timing = page().model().timeToButton!;
    expect(timing.componentLabel).toBe("Buttons #2");
    expect(timing.phases.map((p) => [p.id, p.ms])).toEqual([
      ["before-request", 4646],
      ["sdk-load", 94],
      ["page-setup", 22],
      ["render", 454],
    ]);
    expect(timing.totalMs).toBe(5216);
    expect(timing.phases[1].note).toBe("86 ms of it downloading");
  });

  it("is absent until a button has rendered", () => {
    expect(page({ render: false }).model().timeToButton).toBeUndefined();
  });

  it("is absent when the script predates the inspector or follows a route change", () => {
    expect(page({ insertedBy: "existing" }).model().timeToButton).toBeUndefined();
    expect(page({ script: { softNavigation: true } }).model().timeToButton).toBeUndefined();
  });

  it("is in both reports", () => {
    const model = page().model();
    const input = { model, issues: [], findings: [], redacted: true, generatedAt: "now" };
    const md = buildMarkdownReport(input);
    expect(md).toContain("### Time to first button: 5216 ms");
    expect(md).toMatch(/\| Before the SDK was requested .*\| 4646 ms \| 89% \|/);
    expect(md).toContain("- **Added by:** `loadScript https://shop.example.com/static/checkout.chunk.js:1:4100`");
    const json = buildJsonReport(input) as any;
    expect(json.timeToButton.totalMs).toBe(5216);
    expect(json.pageTimings.domContentLoadedT).toBe(T0 + 1200);
    expect(json.sdkLoads[0].insertedByStack).toEqual(STACK);
  });
});

describe("late-sdk-load", () => {
  it("warns when the SDK is requested long after the page painted, and says who added it", () => {
    const [issue] = page().issues("late-sdk-load");
    expect(issue.severity).toBe("warning");
    expect(issue.title).toBe("PayPal SDK is requested 4.6 s into the page load");
    const detail = (label: string) => issue.evidence.find((e) => e.label === label)?.detail;
    expect(detail("SDK script added")).toBe("4.6 s after the page started loading, 3.7 s after its first contentful paint");
    expect(detail("Added by")).toContain("loadScript https://shop.example.com/static/checkout.chunk.js:1:4100 ← useEffect");
    expect(detail("Time to first button")).toBe("5.2 s, of which 4.6 s (89%) passed before the SDK was requested");
  });

  it("is only a note when the gap is modest", () => {
    const [issue] = page({ inserted: 2300 }).issues("late-sdk-load");
    expect(issue.severity).toBe("info");
  });

  it("says nothing when the SDK follows the page closely", () => {
    expect(page({ inserted: 1500 }).issues("late-sdk-load")).toEqual([]);
  });

  it("measures against the page, not the clock: a slow page with a prompt SDK is not flagged", () => {
    const milestones = { "first-contentful-paint": 4200, "dom-content-loaded": 4400 };
    expect(page({ milestones }).issues("late-sdk-load")).toEqual([]);
  });

  it("falls back to DOMContentLoaded, then to the page's start, when no paint was reported", () => {
    const [dcl] = page({ milestones: { "dom-content-loaded": 1200 } }).issues("late-sdk-load");
    expect(dcl.evidence[0].detail).toContain("3.4 s after DOMContentLoaded");
    const [none] = page({ milestones: {} }).issues("late-sdk-load");
    expect(none.severity).toBe("warning");
    expect(none.evidence[0].detail).toBe("4.6 s after the page started loading");
    expect(page({ milestones: {}, inserted: 2500 }).issues("late-sdk-load")).toEqual([]);
  });

  it("ignores a script written in the HTML and one added after a route change", () => {
    expect(page({ insertedBy: "parser" }).issues("late-sdk-load")).toEqual([]);
    expect(page({ script: { softNavigation: true } }).issues("late-sdk-load")).toEqual([]);
  });

  it("is a low-confidence note when the visitor had already interacted", () => {
    const [issue] = page({ script: { afterInteraction: true } }).issues("late-sdk-load");
    expect(issue.severity).toBe("info");
    expect(issue.confidence).toBe("low");
    expect(issue.evidence.map((e) => e.label)).toContain("May be deliberate");
  });

  it("points out a token the script has to wait for, and a loader library", () => {
    const [issue] = page({ attrs: { "data-user-id-token": "tok", "data-react-paypal-script-id": "x" } }).issues("late-sdk-load");
    const labels = issue.evidence.map((e) => e.label);
    expect(labels).toContain("Needs a token");
    expect(labels).toContain("Loader");
  });

  it("looks at the first load into a global only", () => {
    const log = page({ inserted: 1500 });
    log.raw({ type: "sdk-script", scriptId: 2, src: SRC, attrs: {}, insertedBy: "dynamic", async: true, defer: false, inHead: true, t: T0 + 9000, pt: 9000 } as any);
    expect(log.issues("late-sdk-load")).toEqual([]);
  });
});
