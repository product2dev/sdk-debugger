import { describe, expect, it } from "vitest";
import hljs from "highlight.js/lib/core";
import javascript from "highlight.js/lib/languages/javascript";
import { annotateCode, applyAnnotations, formatValue } from "../../src/analysis/annotate";
import { Log, fn, visibleTarget } from "./helpers";

hljs.registerLanguage("javascript", javascript);

const CODE = `function mount(sdk, selector) {
  const options = {
    style: { layout: "vertical" },
    fundingSource: "paypal",
    createOrder: async function () {
      const res = await fetch("/api/orders", { method: "POST" });
      return (await res.json()).id;
    },
    onApprove: (data, actions) => {
      return fetch("/api/orders/" + data.orderID + "/capture").then(() => actions.redirect());
    },
    onError: handleError,
  };
  sdk.Buttons(options).render(selector);
}
function handleError(err) {
  console.error(err.message);
}`;

function model(called = true) {
  const log = new Log();
  const id = log.component("Buttons", {
    style: { layout: "vertical" },
    fundingSource: "paypal",
    createOrder: fn("async function(){}", "createOrder"),
    onApprove: fn("(data, actions)=>{}", "onApprove"),
    onError: fn("function handleError(err){}", "handleError"),
  });
  log.render(id, visibleTarget("#paypal-buttons"));
  if (called) {
    log.callback(id, "createOrder", { args: [{ paymentSource: "paypal" }], outcome: "resolved", value: "ORDER-1" });
    log.callback(id, "onApprove", { args: [{ orderID: "ORDER-1", payerID: "P1" }, { redirect: fn("function(){}", "redirect") }], outcome: "resolved" });
  }
  return log.model();
}

const textOf = (a: { start: number; end: number }) => CODE.slice(a.start, a.end);

describe("annotateCode", () => {
  it("marks where each callback is defined, with its lines and call count", () => {
    const { callbacks, annotations } = annotateCode(CODE, model().components);
    expect(callbacks.map((c) => [c.name, c.startLine, c.endLine, c.calls])).toEqual([
      ["createOrder", 4, 7, 1],
      ["onApprove", 8, 10, 1],
      ["onError", 11, 11, 0],
      ["onError", 15, 17, 0], // followed to the function it refers to
    ]);
    const marks = annotations.filter((a) => a.kind === "callback");
    expect(marks.map(textOf)).toEqual(["createOrder", "onApprove", "onError"]);
    expect(marks[0].tip).toContain("callback passed to Buttons #1");
    expect(marks[0].tip).toContain('Called 1 time. Last call resolved with "ORDER-1"');
    expect(marks[2].tip).toContain("Not called yet");
  });

  it("attaches recorded arguments to callback parameters wherever they are used", () => {
    const { annotations } = annotateCode(CODE, model().components);
    const params = annotations.filter((a) => a.kind === "param");
    expect(params.map(textOf)).toEqual(["data", "actions", "data", "actions", "err", "err"]);
    expect(params[0].tip).toContain("1st argument of onApprove");
    expect(params[0].tip).toContain('"orderID": "ORDER-1"');
    expect(params[1].tip).toContain("ƒ redirect()");
    expect(params[4].tip).toContain("onError has not been called yet");
    // `data.orderID`: the property name is not the parameter.
    expect(annotations.some((a) => textOf(a) === "orderID")).toBe(false);
  });

  it("attaches config values to option names, the options variable and the render target", () => {
    const { annotations } = annotateCode(CODE, model().components);
    const config = annotations.filter((a) => a.kind === "config");
    expect(config.map(textOf)).toEqual(["style", "fundingSource", "options"]);
    expect(config[1].tip).toBe('fundingSource — option passed to Buttons #1\n"paypal"');
    expect(config[2].tip).toContain("the options passed to Buttons #1");
    expect(config[2].tip).toContain("ƒ createOrder()");
    const [target] = annotations.filter((a) => a.kind === "target");
    expect(textOf(target)).toBe("selector");
    expect(target.tip).toContain("#paypal-buttons");
    expect(target.tip).toContain("found and visible");
  });

  it("says so when a callback has not run", () => {
    const { annotations } = annotateCode(CODE, model(false).components);
    expect(annotations.find((a) => a.kind === "param" && textOf(a) === "data")!.tip).toContain("has not been called yet");
  });

  it("annotates the parameters of a lone callback source", () => {
    for (const src of ["(data, actions) => actions.order.capture(data.orderID)", "function (data, actions) { return data.orderID; }", "async onApprove(data, actions) { return data.orderID; }", "data => data.orderID"]) {
      const { annotations, callbacks } = annotateCode(src, model().components, { rootCallback: "onApprove" });
      expect(callbacks).toEqual([]);
      expect(annotations.length).toBeGreaterThanOrEqual(2);
      expect(annotations.every((a) => a.kind === "param" && /^(data|actions)$/.test(src.slice(a.start, a.end)))).toBe(true);
      expect(annotations[0].tip).toContain("ORDER-1");
    }
  });

  it("reads destructured parameters", () => {
    const src = "({ orderID }) => capture(orderID)";
    const { annotations } = annotateCode(src, model().components, { rootCallback: "onApprove" });
    expect(annotations.map((a) => src.slice(a.start, a.end))).toEqual(["orderID", "orderID"]);
    expect(annotations[0].tip).toContain('"ORDER-1"');
  });

  it("returns nothing for code unrelated to the components, or when there are none", () => {
    expect(annotateCode("function a(b){return b.c({clientId:1})}", model().components)).toEqual({ annotations: [], callbacks: [] });
    expect(annotateCode(CODE, [])).toEqual({ annotations: [], callbacks: [] });
  });
});

describe("applyAnnotations", () => {
  it("wraps the annotated ranges without changing the text", () => {
    const { annotations } = annotateCode(CODE, model().components);
    const html = hljs.highlight(CODE, { language: "javascript" }).value;
    const out = applyAnnotations(html, annotations);
    const strip = (h: string) => h.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
    expect(strip(out)).toBe(CODE);
    const marked = Array.from(out.matchAll(/<span class="ann ann-(\w+)" data-tip="[^"]*">([^<]+)<\/span>/g)).map((m) => `${m[1]}:${m[2]}`);
    expect(marked).toEqual(expect.arrayContaining(["callback:createOrder", "callback:onApprove", "config:fundingSource", "param:data", "target:selector"]));
    // Balanced markup.
    expect((out.match(/<span/g) ?? []).length).toBe((out.match(/<\/span>/g) ?? []).length);
  });

  it("escapes tooltips and counts entities as one character", () => {
    const out = applyAnnotations("a &lt; <span class=\"x\">bc</span>", [{ start: 4, end: 6, kind: "param", tip: 'say "hi" <b>' }]);
    expect(out).toContain('data-tip="say &quot;hi&quot; &lt;b&gt;">bc</span>');
    expect(out.startsWith("a &lt; ")).toBe(true);
  });
});

describe("formatValue", () => {
  it("renders markers readably and truncates long values", () => {
    expect(formatValue({ a: { $t: "undefined" }, el: { $t: "el", desc: "div#x" } })).toBe('{\n  "a": "undefined",\n  "el": "<div#x>"\n}');
    expect(formatValue(undefined)).toBe("(not passed)");
    expect(formatValue("x".repeat(5000)).length).toBeLessThan(1600);
  });
});
