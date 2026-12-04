import type { Serialized } from "./events";

/**
 * Reads tokens that carry JSON: JWTs (`header.payload.signature`, each part base64url) and plain
 * base64-encoded JSON objects (PayPal and Braintree client tokens come in both shapes). Nothing is
 * verified — this only makes the contents readable.
 */

export interface DecodedToken {
  kind: "JWT" | "base64 JSON";
  /** JWTs only. */
  header?: { [key: string]: Serialized };
  payload: { [key: string]: Serialized };
  /** JWTs only: left as it is (it is not JSON). */
  signature?: string;
  /** The time claims of the payload (`iat`, `nbf`, `exp`: seconds since 1970) as ISO dates. */
  times: { issued?: string; notBefore?: string; expires?: string };
}

const JWT_RE = /^[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*$/;
const BASE64_RE = /^[A-Za-z0-9+/_-]{24,}={0,2}$/;

function decodeObject(part: string): { [key: string]: Serialized } | null {
  try {
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { [key: string]: Serialized }) : null;
  } catch {
    return null;
  }
}

function isoTime(value: Serialized | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function times(payload: { [key: string]: Serialized }): DecodedToken["times"] {
  const out: DecodedToken["times"] = {};
  const issued = isoTime(payload.iat);
  const notBefore = isoTime(payload.nbf);
  const expires = isoTime(payload.exp);
  if (issued) out.issued = issued;
  if (notBefore) out.notBefore = notBefore;
  if (expires) out.expires = expires;
  return out;
}

export function decodeToken(text: string): DecodedToken | null {
  const token = text.trim();
  if (token.length > 100_000) return null;
  if (JWT_RE.test(token)) {
    const [head, body, signature] = token.split(".");
    const header = decodeObject(head);
    const payload = decodeObject(body);
    if (header && payload) return { kind: "JWT", header, payload, signature, times: times(payload) };
    return null;
  }
  if (BASE64_RE.test(token)) {
    const payload = decodeObject(token);
    if (payload) return { kind: "base64 JSON", payload, times: times(payload) };
  }
  return null;
}
