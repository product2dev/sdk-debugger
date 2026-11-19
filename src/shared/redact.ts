import type { PpiEvent, Serialized } from "./events";

/**
 * Redaction of secrets and PII. Applied to events before they are displayed or exported, unless the
 * user turns on "show raw". (Card data never gets this far: it is removed at capture time.)
 */

const SECRET_KEY_RE =
  /(token|secret|password|passwd|authorization|auth[-_]?code|authcode|api[-_]?key|nonce|signature|assertion|credential|session[-_]?id|cookie)/i;
const PII_KEY_RE =
  /^(e?-?mail(_?address)?|payer[-_]?id|payerid|given[-_]?name|sur[-_]?name|first[-_]?name|last[-_]?name|full[-_]?name|middle[-_]?name|name|phone(_?number)?|national[-_]?number|birth[-_]?date|dob|tax[-_]?id|address[-_]?line[-_]?[12]|line[12]|street|admin[-_]?area[-_]?[1-4]|postal[-_]?code|zip|city|state|recipient[-_]?name|payer|shipping[-_]?address|billing[-_]?address|shipping|address|customer[-_]?id|account[-_]?id|ip[-_]?address)$/i;
/** Keys that look sensitive by the patterns above but are not. */
const SAFE_KEY_RE =
  /^(name|state|city)$/i;
/** Parents under which `name`, `state`, `city` are personal data. */
const PERSON_PARENT_RE = /payer|shipping|billing|address|customer|recipient|buyer|card|payment[-_]?source/i;
/** Object keys whose whole subtree is personal data. */
const PII_SUBTREE_RE = /^(payer|shipping[-_]?address|billing[-_]?address|shippingAddress|billingAddress|address|payer_info|buyer)$/i;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g;
const ACCESS_TOKEN_RE = /\bA21AA[A-Za-z0-9_-]{20,}/g;

const SECRET_ATTRS = new Set([
  "data-client-token",
  "data-user-id-token",
  "data-sdk-client-token",
  "data-csp-nonce",
  "nonce",
]);

/** Query params in captured URLs whose values are secrets or personal data. */
const SECRET_QUERY_RE = /([?&](?:[^=&]*(?:token|secret|password|email|signature|auth)[^=&]*)=)[^&#]*/gi;

export function maskMiddle(value: string, keepStart = 6, keepEnd = 4): string {
  if (value.length <= keepStart + keepEnd + 3) return value.length <= 4 ? value : value.slice(0, 2) + "…";
  return `${value.slice(0, keepStart)}…${value.slice(-keepEnd)}`;
}

/** Client IDs are public but identify the merchant account, so they are shown partially masked. */
export function maskClientId(clientId: string): string {
  if (/^(sb|test|sandbox)$/i.test(clientId)) return clientId;
  if (clientId.includes("…")) return clientId; // already masked
  return maskMiddle(clientId, 6, 4);
}

export function redactString(text: string): string {
  return text
    .replace(JWT_RE, "[token redacted]")
    .replace(BEARER_RE, "$1 [redacted]")
    .replace(ACCESS_TOKEN_RE, "[token redacted]")
    .replace(EMAIL_RE, "[email redacted]");
}

export function redactUrl(url: string): string {
  return redactString(
    url
      .replace(SECRET_QUERY_RE, "$1[redacted]")
      .replace(/([?&]client-id=)([^&#]+)/gi, (_m, prefix: string, id: string) => prefix + maskClientId(id)),
  );
}

function isPersonKey(key: string, parentKey: string | undefined): boolean {
  if (!PII_KEY_RE.test(key)) return false;
  if (SAFE_KEY_RE.test(key)) return !!parentKey && PERSON_PARENT_RE.test(parentKey);
  return true;
}

export function redactValue(value: Serialized, key?: string, parentKey?: string, inPii = false): Serialized {
  if (value === null) return null;
  if (typeof value === "string") {
    if (key !== undefined) {
      if (/^client[-_]?id$/i.test(key)) return maskClientId(value);
      if (SECRET_KEY_RE.test(key) && value.length > 0) return `[redacted ${value.length} chars]`;
      if ((inPii || isPersonKey(key, parentKey)) && value.length > 0) return "[redacted]";
    } else if (inPii && value.length > 0) {
      return "[redacted]";
    }
    return redactString(value);
  }
  if (typeof value !== "object") {
    if (inPii && typeof value === "number") return "[redacted]";
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v, key, parentKey, inPii));

  const marker = (value as any).$t;
  if (marker === "fn") return value; // source code is what the tool is for
  if (marker === "error") {
    return { ...value, message: redactString(String((value as any).message ?? "")) };
  }
  if (typeof marker === "string") return value;

  const out: { [k: string]: Serialized } = {};
  for (const k of Object.keys(value)) {
    const child = (value as any)[k] as Serialized;
    const subtreeIsPii = inPii || (PII_SUBTREE_RE.test(k) && typeof child === "object" && child !== null);
    out[k] = redactValue(child, k, key, subtreeIsPii);
  }
  return out;
}

export function redactAttrs(attrs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) {
    out[k] = SECRET_ATTRS.has(k.toLowerCase()) && v ? `[redacted ${v.length} chars]` : redactString(v);
  }
  return out;
}

function redactBody(body: string | undefined): string | undefined {
  if (body === undefined) return undefined;
  try {
    const parsed = JSON.parse(body);
    return JSON.stringify(redactValue(parsed as Serialized));
  } catch {
    return redactString(body).replace(
      /\b((?:[\w-]*(?:token|secret|password|email|name|phone|address)[\w-]*)=)[^&\s]*/gi,
      "$1[redacted]",
    );
  }
}

/** Returns a redacted deep copy of an event. */
export function redactEvent<E extends PpiEvent>(event: E): E {
  const e: any = { ...event };
  e.frameUrl = redactUrl(event.frameUrl);
  switch (event.type) {
    case "sdk-script":
      e.attrs = redactAttrs(event.attrs);
      e.src = redactUrl(event.src);
      break;
    case "component-create":
      e.config = redactValue(event.config);
      break;
    case "sdk-script-loaded":
    case "sdk-global":
      break;
    case "note":
      e.message = redactString(event.message);
      break;
    case "component-method":
      e.args = event.args.map((a) => redactValue(a));
      break;
    case "component-method-result":
      if (event.value !== undefined) e.value = redactValue(event.value);
      break;
    case "callback-start":
      e.args = event.args.map((a) => redactValue(a));
      break;
    case "callback-end":
      if (event.value !== undefined) e.value = redactValue(event.value);
      if (event.error) e.error = { ...event.error, message: redactString(event.error.message) };
      break;
    case "action-call":
      e.args = event.args.map((a) => redactValue(a));
      break;
    case "api-call":
      e.args = event.args.map((a) => redactValue(a));
      if (event.result !== undefined) e.result = redactValue(event.result);
      break;
    case "network":
      e.url = redactUrl(event.url);
      e.requestBody = redactBody(event.requestBody);
      e.responseBody = redactBody(event.responseBody);
      break;
    case "dom-element":
      e.attrs = redactAttrs(event.attrs);
      break;
  }
  return e as E;
}

export function redactEvents<E extends PpiEvent>(events: E[]): E[] {
  return events.map(redactEvent);
}
