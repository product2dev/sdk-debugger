import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { minify } from "terser";
import { SourceMapStore, decodeDataUrl, extractSourceMappingURL, resolveMapUrl } from "../../src/analysis/sourcemap";
import { analyzeSource } from "../../src/analysis/static";
import { paypalDetector } from "../../src/detectors/paypal";

const source = readFileSync(new URL("../../test-fixtures/src/v5-server/app.js", import.meta.url), "utf8");
const SCRIPT_URL = "https://shop.example.com/static/app.min.js";

async function build(url: "inline" | string) {
  const out = await minify({ "src/checkout.js": source }, { compress: { toplevel: true }, mangle: { toplevel: true }, sourceMap: { includeSources: true, url } });
  return { code: out.code!, map: out.map as string };
}

describe("extractSourceMappingURL", () => {
  it("reads line and block comments", () => {
    expect(extractSourceMappingURL("var a=1;\n//# sourceMappingURL=app.js.map")).toBe("app.js.map");
    expect(extractSourceMappingURL("var a=1;\n//# sourceMappingURL=app.js.map\n")).toBe("app.js.map");
    expect(extractSourceMappingURL("var a=1;\n//@ sourceMappingURL=legacy.map")).toBe("legacy.map");
    expect(extractSourceMappingURL("a{}\n/*# sourceMappingURL=style.css.map */")).toBe("style.css.map");
  });

  it("uses the last comment and ignores ones that are not trailing", () => {
    expect(extractSourceMappingURL("//# sourceMappingURL=first.map\nvar a;\n//# sourceMappingURL=last.map")).toBe("last.map");
    expect(extractSourceMappingURL('var s="//# sourceMappingURL=fake.map";doSomething();')).toBeNull();
    expect(extractSourceMappingURL("//# sourceMappingURL=early.map\nvar lots = 'of code after';")).toBeNull();
    expect(extractSourceMappingURL("var a=1;")).toBeNull();
  });

  it("finds very long inline maps", async () => {
    const { code } = await build("inline");
    const url = extractSourceMappingURL(code)!;
    expect(url.startsWith("data:application/json")).toBe(true);
    expect(url.length).toBeGreaterThan(4000);
  });
});

describe("map URL handling", () => {
  it("resolves relative, absolute and data URLs", () => {
    expect(resolveMapUrl(SCRIPT_URL, "app.min.js.map")).toBe("https://shop.example.com/static/app.min.js.map");
    expect(resolveMapUrl(SCRIPT_URL, "/maps/app.map")).toBe("https://shop.example.com/maps/app.map");
    expect(resolveMapUrl(SCRIPT_URL, "https://cdn.example.com/a.map")).toBe("https://cdn.example.com/a.map");
    expect(resolveMapUrl(SCRIPT_URL, "data:application/json;base64,e30=")).toBe("data:application/json;base64,e30=");
  });

  it("decodes data URLs", () => {
    expect(decodeDataUrl("data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==")).toBe('{"version":3}');
    expect(decodeDataUrl("data:application/json,%7B%22version%22%3A3%7D")).toBe('{"version":3}');
    expect(decodeDataUrl("not a data url")).toBeNull();
  });
});

describe("SourceMapStore", () => {
  it("maps a minified call site back to the original file, line and code", async () => {
    const { code, map } = await build("app.min.js.map");
    const requested: string[] = [];
    const store = new SourceMapStore(async (url) => {
      requested.push(url);
      return url.endsWith(".map") ? map : null;
    });
    expect(await store.load(SCRIPT_URL, code)).toBe("mapped");
    expect(requested).toEqual(["https://shop.example.com/static/app.min.js.map"]);

    // Stack traces point at the `Buttons` identifier in `paypal.Buttons(`.
    const col = code.indexOf(".Buttons(") + 2;
    const original = store.resolve(SCRIPT_URL, 1, col)!;
    expect(original.source).toBe("src/checkout.js");
    const expectedLine = source.split("\n").findIndex((l) => l.includes("paypal.Buttons({")) + 1;
    expect(original.line).toBe(expectedLine);
    expect(original.snippet!.lines.join("\n")).toContain("paypal.Buttons({");
    expect(original.snippet!.startLine).toBe(expectedLine - 3);
    store.destroy();
  });

  it("recovers the original source of a whole static finding", async () => {
    const { code, map } = await build("app.min.js.map");
    const store = new SourceMapStore(async () => map);
    await store.load(SCRIPT_URL, code);
    const [finding] = analyzeSource({ url: SCRIPT_URL, content: code }, paypalDetector);
    const original = store.originalRange(SCRIPT_URL, finding.start, finding.end)!;
    const text = original.snippet!.lines.join("\n");
    expect(text).toContain("function initPayPalCheckout()");
    expect(text).toContain("createOrder: createOrderOnServer");
    expect(text).toContain('.render("#paypal-button-container")');
    store.destroy();
  });

  it("supports inline (data URL) maps without fetching", async () => {
    const { code } = await build("inline");
    let fetched = 0;
    const store = new SourceMapStore(async () => {
      fetched++;
      return null;
    });
    expect(await store.load(SCRIPT_URL, code)).toBe("mapped");
    expect(fetched).toBe(0);
    expect(store.resolve(SCRIPT_URL, 1, code.indexOf(".Buttons(") + 2)!.source).toBe("src/checkout.js");
    store.destroy();
  });

  it("resolves stack frames", async () => {
    const { code, map } = await build("app.min.js.map");
    const store = new SourceMapStore(async () => map);
    await store.load(SCRIPT_URL, code);
    const frame = { url: SCRIPT_URL, line: 1, col: code.indexOf('.render("#paypal-button-container")') + 2 };
    expect(store.resolveFrame(frame)!.snippet!.lines.join("\n")).toContain(".render(");
    expect(store.resolveFrame({ url: "https://other.example.com/x.js", line: 1, col: 1 })).toBeNull();
    store.destroy();
  });

  it("reports why a map is unavailable", async () => {
    const { code } = await build("app.min.js.map");
    const none = new SourceMapStore(async () => null);
    expect(await none.load("https://a.example/no-comment.js", "var a=1;")).toBe("no-comment");
    expect(await none.load("https://a.example/unreachable.js", code)).toBe("unreachable");
    const invalid = new SourceMapStore(async () => "<html>404</html>");
    expect(await invalid.load("https://a.example/invalid.js", code)).toBe("invalid");
    const throwing = new SourceMapStore(async () => {
      throw new Error("network down");
    });
    expect(await throwing.load("https://a.example/throws.js", code)).toBe("unreachable");
    expect(none.resolve("https://a.example/unreachable.js", 1, 1)).toBeNull();
    expect(none.status("https://a.example/unreachable.js")).toBe("unreachable");
  });

  it("strips webpack prefixes and XSSI guards", async () => {
    const { code, map } = await build("app.min.js.map");
    const json = JSON.parse(map);
    json.sources = ["webpack:///./src/checkout.js"];
    const store = new SourceMapStore(async () => ")]}'\n" + JSON.stringify(json));
    expect(await store.load(SCRIPT_URL, code)).toBe("mapped");
    expect(store.resolve(SCRIPT_URL, 1, code.indexOf(".Buttons(") + 2)!.source).toBe("src/checkout.js");
    store.destroy();
  });
});
