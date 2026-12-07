import { describe, expect, it } from "vitest";
import { decodeToken } from "../../src/shared/jwt";

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("token decoding", () => {
  it("reads a JWT's header and payload, and its time claims as dates", () => {
    const token = `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({ iss: "https://api.paypal.com", scope: ["a", "b"], iat: 1_800_000_000, exp: 1_800_000_900, name: "Zoë" })}.c2lnbmF0dXJl`;
    expect(decodeToken(` ${token}\n`)).toEqual({
      kind: "JWT",
      header: { alg: "RS256", typ: "JWT" },
      payload: { iss: "https://api.paypal.com", scope: ["a", "b"], iat: 1_800_000_000, exp: 1_800_000_900, name: "Zoë" },
      signature: "c2lnbmF0dXJl",
      times: { issued: "2027-01-15T08:00:00.000Z", expires: "2027-01-15T08:15:00.000Z" },
    });
  });

  it("reads an unsigned JWT and a base64 JSON token", () => {
    expect(decodeToken(`${b64url({ alg: "none" })}.${b64url({ sub: "x" })}.`)).toMatchObject({ kind: "JWT", payload: { sub: "x" }, signature: "" });
    const plain = Buffer.from(JSON.stringify({ version: 2, paypal: { clientId: "abc" } })).toString("base64");
    expect(decodeToken(plain)).toEqual({ kind: "base64 JSON", payload: { version: 2, paypal: { clientId: "abc" } }, times: {} });
  });

  it("leaves everything else alone", () => {
    for (const text of ["", "hello", "PLACEHOLDER-CLIENT-TOKEN.replace-with-real-sandbox-credentials", "a.b.c", "www.paypal.com", "5O190127TN364715T", "AZDxjDScFpQtjWTOUtWKbyN_bDt4OgqaF4eYXlewfBP4", `${b64url([1, 2])}.${b64url("x")}.sig`]) {
      expect(decodeToken(text), text).toBeNull();
    }
  });
});
