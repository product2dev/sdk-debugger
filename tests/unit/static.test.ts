import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { minify } from "terser";
import { analyzeSource, extractAtPosition, extractInlineScripts, findingContainsFrame, findingForFrames, parseProgram } from "../../src/analysis/static";
import { paypalDetector } from "../../src/detectors/paypal";

const fixture = (name: string) => readFileSync(new URL(`../../test-fixtures/src/${name}/app.js`, import.meta.url), "utf8");

async function minified(code: string): Promise<string> {
  const out = await minify(code, { compress: { toplevel: true }, mangle: { toplevel: true } });
  return out.code!;
}

describe("static extractor", () => {
  it("finds the Buttons call in a minified bundle and extracts its enclosing function", async () => {
    const content = await minified(fixture("v5-server"));
    expect(content.split("\n").length).toBe(1);
    const findings = analyzeSource({ url: "https://shop.example.com/app.min.js", content }, paypalDetector);
    expect(findings).toHaveLength(1);
    const [f] = findings;
    expect(f.kinds).toEqual(expect.arrayContaining(["call:Buttons", "prop:createOrder", "prop:onApprove"]));
    expect(f.enclosing).toBe("function");
    expect(f.code).toContain(".Buttons(");
    expect(f.code).toContain('.render("#paypal-button-container")');
    // The extraction is the surrounding function, not the whole bundle.
    expect(f.code.length).toBeLessThan(content.length);
    expect(f.parseMode).toBe("module");
    expect(f.library).toBeUndefined();
    // Positions are 1-based and point at the extracted text.
    expect(content.slice(f.start.col - 1, f.start.col - 1 + 20)).toBe(f.code.slice(0, 20));
  });

  it("flags client-side order creation and capture", async () => {
    const content = await minified(fixture("v5-client-order"));
    const [f] = analyzeSource({ url: "https://shop.example.com/app.min.js", content }, paypalDetector);
    expect(f.kinds).toEqual(expect.arrayContaining(["client-order:order.create", "client-order:order.capture", "call:Buttons"]));
    expect(f.matches.find((m) => m.kind === "client-order:order.create")!.label).toBe("actions.order.create()");
  });

  it("finds v6 calls and merges nested matches into one finding per function", async () => {
    const content = await minified(fixture("v6-onetime"));
    const findings = analyzeSource({ url: "https://shop.example.com/app.min.js", content }, paypalDetector);
    const kinds = findings.flatMap((f) => f.kinds);
    expect(kinds).toEqual(expect.arrayContaining(["call:createInstance", "call:createPayPalOneTimePaymentSession", "call:findEligibleMethods", "prop:onApprove"]));
    // No finding is nested inside another.
    for (const a of findings) {
      for (const b of findings) {
        if (a === b) continue;
        const inside = (a.start.col >= b.start.col && a.end.col <= b.end.col);
        expect(inside).toBe(false);
      }
    }
  });

  it("finds a dynamically built SDK URL", async () => {
    const content = await minified(fixture("duplicate-sdk"));
    const findings = analyzeSource({ url: "https://shop.example.com/app.min.js", content }, paypalDetector);
    expect(findings.flatMap((f) => f.kinds).some((k) => k.startsWith("string:"))).toBe(true);
    expect(findings.some((f) => f.code.includes("paypal.com/sdk/js"))).toBe(true);
  });

  it("skips scripts with nothing PayPal-related without parsing them", () => {
    const content = "function add(a,b){return a+b}console.log(add(1,2));";
    expect(analyzeSource({ url: "https://shop.example.com/util.js", content }, paypalDetector)).toEqual([]);
  });

  it("does not report generic look-alikes with no PayPal context", () => {
    const content = 'const ui={Buttons:1};function onError(e){console.log(e)}var client={clientId:"analytics-123"};track(client);';
    const findings = analyzeSource({ url: "https://shop.example.com/analytics.js", content }, paypalDetector);
    // `clientId` matches by name, so this is found — but it is the only thing found.
    expect(findings.every((f) => f.kinds.every((k) => k === "prop:clientId"))).toBe(true);
  });

  it("keeps large bundles readable by extracting only the enclosing function", async () => {
    const filler = Array.from({ length: 400 }, (_, i) => `function helper${i}(a){return a*${i}+"${"z".repeat(40)}"}window.h${i}=helper${i};`).join("\n");
    const content = await minified(`${filler}\n(function(){${fixture("v5-server")}})();`);
    expect(content.length).toBeGreaterThan(20000);
    const findings = analyzeSource({ url: "https://shop.example.com/bundle.js", content }, paypalDetector);
    expect(findings).toHaveLength(1);
    expect(findings[0].code.length).toBeLessThan(2000);
    expect(findings[0].code).toContain(".Buttons(");
  });

  it("falls back to an object or statement when the enclosing function is too large", async () => {
    const padding = Array.from({ length: 300 }, (_, i) => `console.log("line ${i} ${"p".repeat(30)}");`).join("");
    const content = `function huge(){${padding}paypal.Buttons({createOrder:function(){return fetch("/o")},onApprove:function(d){return d}}).render("#x");${padding}}`;
    const findings = analyzeSource({ url: "https://shop.example.com/huge.js", content }, paypalDetector, { maxExtract: 2000 });
    expect(findings).toHaveLength(1);
    expect(findings[0].enclosing).toBe("statement");
    expect(findings[0].code.startsWith("paypal.Buttons(")).toBe(true);
    expect(findings[0].code.length).toBeLessThan(200);
  });

  it("parses syntactically broken scripts tolerantly", () => {
    const content = 'function init(){ paypal.Buttons({ createOrder: function(){ return fetch("/orders") }, onApprove: function(d){ }).render("#x") ';
    const parsed = parseProgram(content);
    expect(parsed?.mode).toBe("loose");
    const findings = analyzeSource({ url: "https://shop.example.com/broken.js", content }, paypalDetector);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0].parseMode).toBe("loose");
    expect(findings.flatMap((f) => f.kinds)).toContain("call:Buttons");
  });

  it("recognises wrapper-library internals", () => {
    const content =
      'function PayPalButtons(p){var b=window.paypal.Buttons(p);if(!b)throw new Error("Failed to render <PayPalButtons /> component. ");b.render(p.el)}';
    const [f] = analyzeSource({ url: "https://shop.example.com/vendor.js", content }, paypalDetector);
    expect(f.library).toBe("react-paypal-js");
  });

  it("recognises react-paypal-js component references", () => {
    const content = 'import*as r from"@paypal/react-paypal-js";function C(){return h(r.PayPalScriptProvider,{options:{clientId:"test"}},h(r.PayPalButtons,{createOrder:c}))}';
    const findings = analyzeSource({ url: "https://shop.example.com/app.js", content }, paypalDetector);
    const kinds = findings.flatMap((f) => f.kinds);
    expect(kinds).toEqual(expect.arrayContaining(["ref:PayPalScriptProvider", "ref:PayPalButtons", "prop:createOrder", "prop:clientId"]));
  });
});

describe("inline scripts", () => {
  const html = [
    "<!doctype html>",
    "<html><head>",
    '<script src="https://www.paypal.com/sdk/js?client-id=test"></script>',
    '<script type="application/ld+json">{"@type":"Product"}</script>',
    "</head><body>",
    '<div id="buttons"></div>',
    "<script>",
    "  paypal.Buttons({",
    "    createOrder: function () { return fetch('/orders'); }",
    "  }).render('#buttons');",
    "</script>",
    "</body></html>",
  ].join("\n");

  it("extracts inline scripts with their position in the document", () => {
    const scripts = extractInlineScripts(html, "https://shop.example.com/checkout");
    expect(scripts).toHaveLength(1);
    expect(scripts[0].lineOffset).toBe(7);
    expect(scripts[0].content).toContain("paypal.Buttons");
  });

  it("reports findings in document coordinates so they line up with stack traces", () => {
    const [script] = extractInlineScripts(html, "https://shop.example.com/checkout");
    const [f] = analyzeSource(script, paypalDetector);
    expect(f.start.line).toBe(8);
    const call = f.matches.find((m) => m.kind === "call:Buttons")!;
    expect(call.line).toBe(8);
    // A runtime frame for `paypal.Buttons(` on line 8 of the HTML falls inside the finding.
    expect(findingContainsFrame(f, { url: "https://shop.example.com/checkout", line: 8, col: 10 })).toBe(true);
    expect(findingContainsFrame(f, { url: "https://shop.example.com/checkout", line: 3, col: 10 })).toBe(false);
    expect(findingContainsFrame(f, { url: "https://shop.example.com/other", line: 8, col: 10 })).toBe(false);
  });
});

describe("linking runtime frames to findings", () => {
  it("picks the finding that contains the call site", async () => {
    const content = await minified(fixture("v5-server"));
    const url = "https://shop.example.com/app.min.js";
    const findings = analyzeSource({ url, content }, paypalDetector);
    const col = content.indexOf(".Buttons(") + 2;
    expect(findingForFrames(findings, [{ url, line: 1, col }])).toBe(findings[0]);
    expect(findingForFrames(findings, [{ url, line: 1, col: 1 }])).toBeUndefined();
    // Falls back to outer frames when the innermost one is somewhere else (e.g. inside a library).
    expect(findingForFrames(findings, [{ url: "https://cdn.example.com/lib.js", line: 1, col: 5 }, { url, line: 1, col }])).toBe(findings[0]);
  });
});

describe("relevance", () => {
  const url = "https://shop.example.com/vendor.js";

  it("marks generic names with no PayPal context as weak", () => {
    // Shaped like a bot-detection / analytics script: a `clientId` property and nothing else.
    const content = `var CN=function(a,b){this.cfg={clientId:a,retries:3};this.id=String(Math.random())};`;
    expect(analyzeSource({ url, content }, paypalDetector)).toEqual([]); // pre-filter: nothing PayPal-related

    const mentioned = content + `var other=function(){return "paypal"};var L=function(u){return x.loadScript({clientId:u})};`;
    const findings = analyzeSource({ url, content: mentioned }, paypalDetector);
    expect(findings.length).toBeGreaterThan(0);
    const cn = findings.find((f) => f.code.includes("retries"))!;
    expect(cn.relevance).toBe("weak");
    expect(findings.find((f) => f.code.includes("loadScript"))!.relevance).toBe("weak");
  });

  it("keeps generic names when PayPal is mentioned in the same code", () => {
    const content = `function boot(id){return loader.loadScript({clientId:id,components:"buttons"}).then(function(paypal){return paypal})}`;
    const [f] = analyzeSource({ url, content }, paypalDetector);
    expect(f.relevance).toBe("integration");
  });

  it("treats SDK-specific names as integration code without any mention of PayPal", () => {
    const content = `function mount(s,el){return s.Buttons({createOrder:function(){return fetch("/o")},onApprove:function(d){return fetch("/c/"+d.orderID)}}).render(el)} /* paypal */`;
    const [f] = analyzeSource({ url, content }, paypalDetector);
    expect(f.code).not.toMatch(/paypal/i);
    expect(f.relevance).toBe("integration");
  });

  it("sorts integration code ahead of weak matches", () => {
    const content =
      `var A=function(a){this.cfg={clientId:a}};` +
      `function mount(s,el){return s.Buttons({createOrder:function(){},onApprove:function(){}}).render(el)} /* paypal */`;
    const findings = analyzeSource({ url, content }, paypalDetector);
    expect(findings.map((f) => f.relevance)).toEqual(["integration", "weak"]);
  });
});

describe("extractAtPosition", () => {
  it("extracts the function around a runtime call site that no pattern matched", () => {
    // The SDK is called through an alias, so nothing in this function matches by name.
    const content = `var t=1;function go(k,o){var m="Butt"+"ons";return k[m](o).render("#x")}var u=2;`;
    const col = content.indexOf("k[m](o)") + 1;
    const f = extractAtPosition({ url: "https://shop.example.com/a.js", content }, { line: 1, col }, paypalDetector)!;
    expect(f.code).toBe(`function go(k,o){var m="Butt"+"ons";return k[m](o).render("#x")}`);
    expect(f.kinds).toEqual(["runtime:call-site"]);
    expect(f.relevance).toBe("integration");
    expect(findingContainsFrame(f, { url: "https://shop.example.com/a.js", line: 1, col })).toBe(true);
  });

  it("uses document coordinates for inline scripts", () => {
    const html = `<html>\n<body>\n<script>\nfunction a(){return 1}\nfunction b(p){return p.x()}\n</script>`;
    const [source] = extractInlineScripts(html, "https://shop.example.com/");
    const line = 5;
    const col = "function b(p){return p.x()}".indexOf("p.x()") + 1;
    const f = extractAtPosition(source, { line, col }, paypalDetector)!;
    expect(f.code).toBe("function b(p){return p.x()}");
    expect(f.start.line).toBe(5);
  });

  it("returns nothing for a position outside the script", () => {
    expect(extractAtPosition({ url: "u", content: "var a=1;" }, { line: 9, col: 1 }, paypalDetector)).toBeUndefined();
  });
});
