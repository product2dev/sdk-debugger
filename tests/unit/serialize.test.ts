// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { getPath, isMarker, luhnValid, scrubBody, scrubCardNumbers, serialize, serializeError } from "../../src/shared/serialize";

describe("serialize", () => {
  it("passes plain JSON through", () => {
    const value = { a: 1, b: "two", c: [true, null], d: { e: 1.5 } };
    expect(serialize(value)).toEqual(value);
  });

  it("captures function source and name", () => {
    function createOrder(data: unknown) {
      return data;
    }
    const out = serialize({ createOrder, arrow: () => 42 }) as any;
    expect(out.createOrder.$t).toBe("fn");
    expect(out.createOrder.name).toBe("createOrder");
    expect(out.createOrder.src).toContain("return data");
    expect(out.arrow.src).toContain("42");
  });

  it("uses the unwrap hook so wrapped callbacks show the merchant's source", () => {
    const original = () => "merchant code";
    const wrapper = new Proxy(original, {});
    const out = serialize({ cb: wrapper }, { unwrap: (f) => (f === wrapper ? original : f) }) as any;
    expect(out.cb.src).toContain("merchant code");
  });

  it("truncates long function sources", () => {
    const big = new Function(`return "${"x".repeat(500)}"`);
    const out = serialize(big, { maxFnSource: 100 }) as any;
    expect(out.src.length).toBe(100);
    expect(out.truncated).toBe(true);
  });

  it("handles cycles without looping", () => {
    const a: any = { name: "a" };
    a.self = a;
    a.list = [a];
    const out = serialize(a) as any;
    expect(out.self).toEqual({ $t: "cycle" });
    expect(out.list[0]).toEqual({ $t: "cycle" });
  });

  it("does not flag repeated (non-cyclic) references", () => {
    const shared = { x: 1 };
    expect(serialize({ a: shared, b: shared })).toEqual({ a: { x: 1 }, b: { x: 1 } });
  });

  it("describes DOM nodes instead of walking them", () => {
    const el = document.createElement("div");
    el.id = "paypal-buttons";
    el.className = "checkout wide";
    expect(serialize({ el })).toEqual({ el: { $t: "el", desc: "div#paypal-buttons.checkout.wide" } });
    expect(serialize(document)).toEqual({ $t: "el", desc: "#document" });
    expect(serialize(window)).toEqual({ $t: "window" });
  });

  it("marks special values", () => {
    const out = serialize({
      u: undefined,
      big: 10n,
      nan: NaN,
      date: new Date("2026-01-02T03:04:05Z"),
      re: /ab+c/gi,
      err: new TypeError("boom"),
      promise: Promise.resolve(1),
      map: new Map([["k", 1]]),
      set: new Set([1]),
      bytes: new Uint8Array(4),
    }) as any;
    expect(out.u).toEqual({ $t: "undefined" });
    expect(out.big).toEqual({ $t: "bigint", v: "10" });
    expect(out.nan).toEqual({ $t: "number", v: "NaN" });
    expect(out.date).toEqual({ $t: "date", v: "2026-01-02T03:04:05.000Z" });
    expect(out.re).toEqual({ $t: "regexp", v: "/ab+c/gi" });
    expect(out.err).toMatchObject({ $t: "error", name: "TypeError", message: "boom" });
    expect(out.promise).toEqual({ $t: "promise" });
    expect(out.map).toEqual({ $t: "map", entries: [["k", 1]] });
    expect(out.set).toEqual({ $t: "set", values: [1] });
    expect(out.bytes).toEqual({ $t: "opaque", desc: "Uint8Array(4)" });
  });

  it("survives getters that throw", () => {
    const obj = {
      ok: 1,
      get bad() {
        throw new Error("nope");
      },
    };
    const out = serialize(obj) as any;
    expect(out.ok).toBe(1);
    expect(out.bad).toEqual({ $t: "throws", message: "nope" });
  });

  it("limits depth, keys, array length and string length", () => {
    const deep: any = {};
    let cur = deep;
    for (let i = 0; i < 20; i++) cur = cur.next = {};
    expect(JSON.stringify(serialize(deep, { maxDepth: 3 }))).toContain("max-depth");

    const wide: Record<string, number> = {};
    for (let i = 0; i < 200; i++) wide["k" + i] = i;
    const outWide = serialize(wide, { maxKeys: 10 }) as any;
    expect(Object.keys(outWide)).toHaveLength(11);
    expect(outWide.$more).toBe(190);

    const outArr = serialize(Array.from({ length: 100 }, (_, i) => i), { maxArray: 5 }) as any[];
    expect(outArr).toHaveLength(6);
    expect(outArr[5]).toEqual({ $t: "more", count: 95 });

    expect((serialize("y".repeat(100), { maxString: 10 }) as string).startsWith("y".repeat(10) + "…")).toBe(true);
  });

  it("never throws, even for hostile objects", () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("no keys for you");
        },
        get() {
          throw new Error("no gets either");
        },
      },
    );
    expect(() => serialize(hostile)).not.toThrow();
    expect(() => serialize({ nested: hostile })).not.toThrow();
  });
});

describe("card data is never captured", () => {
  it("drops card fields by key", () => {
    const out = serialize({
      payment_source: { card: { number: "4111111111111111", expiry: "2030-01", security_code: "123", name: "A Buyer" } },
      cvv: "999",
      cardNumber: "5555 5555 5555 4444",
      amount: { value: "10.00" },
    }) as any;
    expect(out.payment_source.card.number).toEqual({ $t: "removed", why: "card data" });
    expect(out.payment_source.card.expiry).toEqual({ $t: "removed", why: "card data" });
    expect(out.payment_source.card.security_code).toEqual({ $t: "removed", why: "card data" });
    expect(out.cvv).toEqual({ $t: "removed", why: "card data" });
    expect(out.cardNumber).toEqual({ $t: "removed", why: "card data" });
    expect(out.amount.value).toBe("10.00");
    expect(JSON.stringify(out)).not.toMatch(/4111|5555|999|123"/);
  });

  it("keeps unrelated keys called number or expiry", () => {
    expect(serialize({ invoice: { number: "INV-1001" } })).toEqual({ invoice: { number: "INV-1001" } });
  });

  it("scrubs card numbers inside free text", () => {
    expect(scrubCardNumbers("card 4111 1111 1111 1111 declined")).toBe("card [card number removed] declined");
    expect(scrubCardNumbers("4111-1111-1111-1111")).toBe("[card number removed]");
    expect(serialize("pan=4012888888881881")).toBe("pan=[card number removed]");
  });

  it("leaves numbers that are not card numbers alone", () => {
    expect(scrubCardNumbers("order 1234567890123456 created")).toBe("order 1234567890123456 created"); // fails Luhn
    expect(scrubCardNumbers("total 49.99, qty 2, id 8675309")).toBe("total 49.99, qty 2, id 8675309");
    expect(scrubCardNumbers("ts 1700000000000")).toBe("ts 1700000000000");
    expect(scrubCardNumbers("0000000000000000")).toBe("0000000000000000");
  });

  it("validates Luhn checksums", () => {
    expect(luhnValid("4111111111111111")).toBe(true);
    expect(luhnValid("4111111111111112")).toBe(false);
    expect(luhnValid("378282246310005")).toBe(true);
  });

  it("scrubs request and response bodies", () => {
    const body = JSON.stringify({ card: { number: "4111111111111111", security_code: "123" }, cvv: "456", total: "10.00" });
    const out = scrubBody(body);
    expect(out).not.toContain("4111111111111111");
    expect(out).not.toContain("123");
    expect(out).not.toContain("456");
    expect(out).toContain('"total":"10.00"');
    expect(scrubBody("card_number=4111111111111111&cvv=123&amount=5")).toBe("card_number=[removed]&cvv=[removed]&amount=5");
    expect(scrubBody("x".repeat(50), 10)).toMatch(/^x{10}… \[truncated, 50 chars\]$/);
  });
});

describe("helpers", () => {
  it("serializes errors and non-errors", () => {
    expect(serializeError(new RangeError("bad range"))).toMatchObject({ name: "RangeError", message: "bad range" });
    expect(serializeError("plain string")).toEqual({ name: "string", message: "plain string" });
    expect(serializeError({ message: "duck", name: "Custom" })).toMatchObject({ name: "Custom", message: "duck" });
    expect(serializeError(null)).toEqual({ name: "object", message: "null" });
  });

  it("reads paths and markers from serialized trees", () => {
    const tree = serialize({ style: { color: "gold" }, cb() {} });
    expect(getPath(tree, ["style", "color"])).toBe("gold");
    expect(getPath(tree, ["style", "missing", "deeper"])).toBeUndefined();
    expect(isMarker(getPath(tree, ["cb"]), "fn")).toBe(true);
    expect(isMarker(getPath(tree, ["style"]))).toBe(false);
  });
});
