import { describe, expect, it } from "vitest";
import { redactAttrs, redactEvent, redactString, redactUrl, redactValue } from "../../src/shared/redact";
import { Log } from "./helpers";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

describe("redaction", () => {
  it("redacts tokens by key", () => {
    const out = redactValue({ idToken: JWT, facilitatorAccessToken: "A21AAabc", userIdToken: "x.y.z", orderID: "5O190127TN364715T" }) as any;
    expect(out.idToken).toMatch(/^\[redacted \d+ chars\]$/);
    expect(out.facilitatorAccessToken).toMatch(/^\[redacted/);
    expect(out.userIdToken).toMatch(/^\[redacted/);
    expect(out.orderID).toBe("5O190127TN364715T");
  });

  it("redacts personal data", () => {
    const out = redactValue({
      payerID: "ABCDEFGH12345",
      payer: { email_address: "jane@example.com", name: { given_name: "Jane", surname: "Doe" }, address: { country_code: "US", postal_code: "95131" } },
      shippingAddress: { city: "San Jose", state: "CA", countryCode: "US", postalCode: "95131" },
      purchase_units: [{ amount: { currency_code: "USD", value: "10.00" }, items: [{ name: "Acme mug", quantity: "1" }] }],
    }) as any;
    expect(out.payerID).toBe("[redacted]");
    expect(JSON.stringify(out.payer)).not.toMatch(/jane|Jane|Doe|95131/);
    expect(JSON.stringify(out.shippingAddress)).not.toMatch(/San Jose|95131/);
    // Order contents are not personal data and are what the tool is for.
    expect(out.purchase_units[0].amount).toEqual({ currency_code: "USD", value: "10.00" });
    expect(out.purchase_units[0].items[0].name).toBe("Acme mug");
  });

  it("redacts emails, JWTs and bearer tokens inside strings", () => {
    expect(redactString("contact jane.doe+pp@example.co.uk now")).toBe("contact [email redacted] now");
    expect(redactString(`token=${JWT}`)).toBe("token=[token redacted]");
    expect(redactString("Authorization: Bearer A21AAKabcdefghijklmnop")).toBe("Authorization: Bearer [redacted]");
  });

  it("keeps function sources and non-sensitive config", () => {
    const fnMarker = { $t: "fn", name: "createOrder", src: "() => fetch('/api/orders')" };
    const out = redactValue({ createOrder: fnMarker, style: { color: "gold", label: "pay" }, fundingSource: "paylater", state: "CA" }) as any;
    expect(out.createOrder).toEqual(fnMarker);
    expect(out.style).toEqual({ color: "gold", label: "pay" });
    expect(out.fundingSource).toBe("paylater");
    expect(out.state).toBe("CA"); // `state` is only personal inside an address
  });

  it("redacts secrets in URLs", () => {
    expect(redactUrl("https://shop.example.com/api/pay?token=abc123&email=a%40b.com&cart=7")).toBe(
      "https://shop.example.com/api/pay?token=[redacted]&email=[redacted]&cart=7",
    );
  });

  it("leaves the client ID and the client token in full: they are public, not secrets", () => {
    const url = "https://www.paypal.com/sdk/js?client-id=AZDxjDScFpQtjWTOUtWKbyN_bDt4OgqaF4eYXlewfBP4&currency=USD";
    expect(redactUrl(url)).toBe(url);
    const config = { clientId: "AZDxjDScFpQtjWTOUtWKbyN_bDt4OgqaF4eYXlewfBP4", clientToken: "abcdefghijklmnop", components: ["paypal-payments"] };
    expect(redactValue(config)).toEqual(config);
    // Also when the token is a JWT, which would otherwise be recognised by its shape.
    expect(redactValue({ clientToken: JWT, client_token: JWT, other: JWT })).toEqual({ clientToken: JWT, client_token: JWT, other: "[token redacted]" });
    expect(redactAttrs({ "data-client-token": JWT, "data-user-id-token": JWT })).toEqual({ "data-client-token": JWT, "data-user-id-token": `[redacted ${JWT.length} chars]` });
  });

  it("redacts script attributes, callback args and network bodies in events", () => {
    const log = new Log();
    log.script("https://www.paypal.com/sdk/js?client-id=abc", { "data-sdk-client-token": JWT, "data-user-id-token": "id.token.value", "data-namespace": "pp" });
    const c = log.component("Buttons", {});
    log.callback(c, "onApprove", {
      args: [{ orderID: "ORDER1", payerID: "PAYER1", facilitatorAccessToken: "A21AAsecret" }],
      network: [{ url: "https://shop.example.com/capture?access_token=zzz", requestBody: '{"email":"jane@example.com","orderID":"ORDER1"}', responseBody: "name=Jane&status=ok" }],
    });
    const redacted = log.events.map(redactEvent);
    const text = JSON.stringify(redacted);
    expect(text).not.toContain(JWT);
    expect(text).not.toContain("id.token.value");
    expect(text).not.toContain("PAYER1");
    expect(text).not.toContain("A21AAsecret");
    expect(text).not.toContain("jane@example.com");
    expect(text).not.toContain("zzz");
    expect(text).not.toContain("Jane");
    expect(text).toContain("ORDER1");
    expect(text).toContain('"data-namespace":"pp"');
    // The input is left untouched.
    expect(JSON.stringify(log.events)).toContain(JWT);
  });
});
