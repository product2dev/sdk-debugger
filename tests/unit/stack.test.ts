import { describe, expect, it } from "vitest";
import { formatFrame, pageFrames, parseStack } from "../../src/shared/stack";

const STACK = `Error
    at Object.apply (chrome-extension://abcdefghijklmnop/inject.js:420:19)
    at initCheckout (https://shop.example.com/static/app.min.js:1:6470)
    at async Promise.all (index 0)
    at new Checkout (https://shop.example.com/static/app.min.js:1:9054)
    at https://shop.example.com/static/vendor.js:2:100
    at async load (https://shop.example.com/static/app.min.js:1:120)
    at eval (eval at run (https://shop.example.com/static/app.min.js:1:777), <anonymous>:1:1)
    at HTMLButtonElement.<anonymous> (https://shop.example.com/checkout:42:13)`;

describe("parseStack", () => {
  const frames = parseStack(STACK);

  it("parses named, anonymous, async, constructor and eval frames", () => {
    expect(frames[0]).toEqual({ fn: "apply", url: "chrome-extension://abcdefghijklmnop/inject.js", line: 420, col: 19 });
    expect(frames[1]).toEqual({ fn: "initCheckout", url: "https://shop.example.com/static/app.min.js", line: 1, col: 6470 });
    expect(frames).toContainEqual({ fn: "Checkout", url: "https://shop.example.com/static/app.min.js", line: 1, col: 9054 });
    expect(frames).toContainEqual({ url: "https://shop.example.com/static/vendor.js", line: 2, col: 100 });
    expect(frames).toContainEqual({ fn: "load", url: "https://shop.example.com/static/app.min.js", line: 1, col: 120 });
    expect(frames).toContainEqual({ fn: "eval", url: "https://shop.example.com/static/app.min.js", line: 1, col: 777 });
    expect(frames[frames.length - 1]).toMatchObject({ url: "https://shop.example.com/checkout", line: 42, col: 13 });
  });

  it("drops extension frames so the first frame is the merchant's call site", () => {
    const page = pageFrames(frames);
    expect(page[0].fn).toBe("initCheckout");
    expect(page.every((f) => !f.url.startsWith("chrome-extension://"))).toBe(true);
  });

  it("handles URLs with ports and query strings", () => {
    const [frame] = parseStack("Error\n    at t (http://localhost:4173/v5/app.min.js?v=3:1:647)");
    expect(frame).toEqual({ fn: "t", url: "http://localhost:4173/v5/app.min.js?v=3", line: 1, col: 647 });
  });

  it("returns nothing for missing or garbage stacks", () => {
    expect(parseStack(undefined)).toEqual([]);
    expect(parseStack("just a message")).toEqual([]);
  });

  it("formats frames", () => {
    expect(formatFrame({ fn: "init", url: "https://x/app.js", line: 1, col: 5 })).toBe("init https://x/app.js:1:5");
    expect(formatFrame({ url: "https://x/app.js", line: 1, col: 5 })).toBe("https://x/app.js:1:5");
  });
});
