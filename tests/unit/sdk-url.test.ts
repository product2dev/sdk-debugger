import { describe, expect, it } from "vitest";
import { describeSdkLoad, isPayPalSdkUrl, isV6ScriptUrl, parseSdkUrl } from "../../src/detectors/paypal/sdk-url";

describe("SDK URL detection", () => {
  it("recognises v5 and v6 script URLs", () => {
    expect(isPayPalSdkUrl("https://www.paypal.com/sdk/js?client-id=abc")).toBe(true);
    expect(isPayPalSdkUrl("https://www.sandbox.paypal.com/sdk/js?client-id=abc")).toBe(true);
    expect(isPayPalSdkUrl("https://www.paypal.com/web-sdk/v6/core")).toBe(true);
    expect(isPayPalSdkUrl("https://www.sandbox.paypal.com/web-sdk/v6/core?debug=true")).toBe(true);
    expect(isV6ScriptUrl("https://www.sandbox.paypal.com/web-sdk/v6/core")).toBe(true);
    expect(isV6ScriptUrl("https://www.paypal.com/sdk/js?client-id=abc")).toBe(false);
  });

  it("ignores look-alikes and v6 component scripts", () => {
    expect(isPayPalSdkUrl("https://evil-paypal.com.example/sdk/js?client-id=abc")).toBe(false);
    expect(isPayPalSdkUrl("https://notpaypal.com/sdk/js")).toBe(false);
    expect(isPayPalSdkUrl("https://www.paypal.com/sdk/json")).toBe(false);
    expect(isPayPalSdkUrl("https://www.sandbox.paypal.com/web-sdk/v6.72.5/paypal-payments")).toBe(false);
    expect(isPayPalSdkUrl("https://shop.example.com/app.js?from=paypal.com/sdk/js")).toBe(false);
  });
});

describe("parseSdkUrl", () => {
  it("parses query params, components and namespace", () => {
    const parsed = parseSdkUrl(
      "https://www.paypal.com/sdk/js?client-id=AbC123&currency=EUR&intent=authorize&components=buttons,messages,card-fields&enable-funding=venmo,paylater&commit=false",
      { "data-namespace": "pp", "data-page-type": "cart" },
    );
    expect(parsed.generation).toBe("v5");
    expect(parsed.params).toMatchObject({ "client-id": "AbC123", currency: "EUR", intent: "authorize", commit: "false" });
    expect(parsed.components).toEqual(["buttons", "messages", "card-fields"]);
    expect(parsed.namespace).toBe("pp");
    expect(parsed.env).toBe("unknown");
  });

  it("defaults components to buttons and namespace to paypal", () => {
    const parsed = parseSdkUrl("https://www.paypal.com/sdk/js?client-id=AbC123");
    expect(parsed.components).toEqual(["buttons"]);
    expect(parsed.namespace).toBe("paypal");
  });

  it.each(["sb", "test", "sandbox", "SB"])("treats client-id=%s as sandbox", (id) => {
    expect(parseSdkUrl(`https://www.paypal.com/sdk/js?client-id=${id}`).env).toBe("sandbox");
  });

  it("derives the v6 environment from the script host", () => {
    expect(parseSdkUrl("https://www.sandbox.paypal.com/web-sdk/v6/core").env).toBe("sandbox");
    expect(parseSdkUrl("https://www.paypal.com/web-sdk/v6/core").env).toBe("production");
    expect(parseSdkUrl("https://www.paypal.com/web-sdk/v6/core").generation).toBe("v6");
  });

  it("does not guess the environment of a real client ID on www.paypal.com", () => {
    expect(parseSdkUrl("https://www.paypal.com/sdk/js?client-id=AZDxjDScFpQtjWTOUtWKbyN").env).toBe("unknown");
  });

  it("detects wrapper libraries from script attributes", () => {
    expect(parseSdkUrl("https://www.paypal.com/sdk/js?client-id=x", { "data-js-sdk-library": "paypal-js" }).wrapper).toBe("paypal-js");
    expect(parseSdkUrl("https://www.paypal.com/sdk/js?client-id=x", { "data-react-paypal-script-id": "react-paypal-js-abc" }).wrapper).toBe("react-paypal-js");
    expect(parseSdkUrl("https://www.paypal.com/sdk/js?client-id=x", { "data-sdk-integration-source": "react-paypal-js", "data-js-sdk-library": "paypal-js" }).wrapper).toBe("react-paypal-js");
    expect(parseSdkUrl("https://www.paypal.com/sdk/js?client-id=x").wrapper).toBeUndefined();
  });

  it("reports repeated params", () => {
    const parsed = parseSdkUrl("https://www.paypal.com/sdk/js?client-id=a&currency=USD&currency=EUR");
    expect(parsed.repeated).toEqual(["currency"]);
    expect(parsed.params.currency).toBe("EUR");
  });

  it("survives a malformed URL", () => {
    const parsed = parseSdkUrl("not a url");
    expect(parsed.generation).toBe("unknown");
    expect(parsed.params).toEqual({});
  });
});

describe("describeSdkLoad", () => {
  it("explains each param and attribute", () => {
    const rows = describeSdkLoad("https://www.paypal.com/sdk/js?client-id=sb&commit=false&disable-card=amex&made-up=1", {
      "data-namespace": "pp",
      "data-client-token": "secret-token",
      "data-unknown": "x",
      id: "paypal-sdk",
    });
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(byName["client-id"].meaning).toContain("shared sandbox");
    expect(byName.commit.meaning).toContain("Continue");
    expect(byName["disable-card"].note).toMatch(/deprecated/i);
    expect(byName["made-up"].meaning).toMatch(/not a documented/i);
    expect(byName["data-namespace"].kind).toBe("attribute");
    expect(byName["data-client-token"].secret).toBe(true);
    expect(byName["data-unknown"].meaning).toMatch(/not a documented/i);
    expect(byName.id).toBeUndefined();
  });
});
