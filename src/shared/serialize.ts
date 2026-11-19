import type { Serialized } from "./events";

/**
 * Safe serializer for arbitrary page values. Runs in the page's MAIN world, so it must never throw,
 * never loop forever, and never keep references to page objects.
 *
 * Card data is dropped here, at capture time, and can never reach the extension.
 */

export interface SerializeOptions {
  maxDepth?: number;
  maxKeys?: number;
  maxArray?: number;
  maxString?: number;
  maxFnSource?: number;
  /** Maps instrumentation wrappers back to the merchant's original function. */
  unwrap?: (fn: Function) => Function;
}

const DEFAULTS = {
  maxDepth: 7,
  maxKeys: 80,
  maxArray: 60,
  maxString: 4000,
  maxFnSource: 30000,
};

const fnToString = Function.prototype.toString;
const objToString = Object.prototype.toString;

/** Keys whose values are card data: never captured, regardless of settings. */
const CARD_KEY_RE =
  /^(card[-_ ]?number|cardnumber|number|pan|cvv2?|cvc2?|csc|cvn|security[-_ ]?code|card[-_ ]?security[-_ ]?code|expiry|expiration|exp[-_ ]?(date|month|year))$/i;
/** Parent keys under which a bare `number` / `expiry` key means a card. */
const CARD_PARENT_RE = /card|payment[-_ ]?source|payment[-_ ]?method|credit|debit/i;
const ALWAYS_CARD_KEY_RE =
  /^(card[-_ ]?number|cardnumber|pan|cvv2?|cvc2?|csc|cvn|security[-_ ]?code|card[-_ ]?security[-_ ]?code)$/i;

const PAN_CANDIDATE_RE = /(?<![\d.])(?:\d[ -]?){12,18}\d(?![\d.])/g;

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Replaces anything that looks like a card number (13–19 digits passing the Luhn check). */
export function scrubCardNumbers(text: string): string {
  if (text.length < 13) return text;
  return text.replace(PAN_CANDIDATE_RE, (match) => {
    const digits = match.replace(/[ -]/g, "");
    if (digits.length < 13 || digits.length > 19) return match;
    if (/^(\d)\1+$/.test(digits)) return match;
    return luhnValid(digits) ? "[card number removed]" : match;
  });
}

/** Removes card numbers and CVV-like fields from a raw request/response body. */
export function scrubBody(text: string, maxLength = 8000): string {
  // Named fields first, then anything else that looks like a card number.
  let out = text.replace(
    /("(?:cvv2?|cvc2?|csc|cvn|security_code|securityCode|card_number|cardNumber)"\s*:\s*)"[^"]*"/gi,
    '$1"[removed]"',
  );
  out = out.replace(/\b((?:cvv2?|cvc2?|security_code|card_number)=)[^&\s]*/gi, "$1[removed]");
  out = scrubCardNumbers(out);
  if (out.length > maxLength) out = out.slice(0, maxLength) + `… [truncated, ${text.length} chars]`;
  return out;
}

export function isCardKey(key: string, parentKey?: string): boolean {
  if (ALWAYS_CARD_KEY_RE.test(key)) return true;
  if (CARD_KEY_RE.test(key) && parentKey && CARD_PARENT_RE.test(parentKey)) return true;
  return false;
}

function isDomNode(value: any): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value.nodeType === "number" &&
    typeof value.nodeName === "string"
  );
}

export function describeElement(el: any): string {
  try {
    if (el.nodeType === 9) return "#document";
    if (el.nodeType !== 1) return String(el.nodeName).toLowerCase();
    let out = String(el.localName || el.nodeName).toLowerCase();
    if (el.id) out += "#" + el.id;
    const cls = typeof el.className === "string" ? el.className.trim() : "";
    if (cls) out += "." + cls.split(/\s+/).slice(0, 4).join(".");
    return out;
  } catch {
    return "element";
  }
}

export function functionSource(fn: Function, maxLength = DEFAULTS.maxFnSource): { src: string; truncated: boolean } {
  let src: string;
  try {
    src = fnToString.call(fn);
  } catch {
    src = "/* source unavailable */";
  }
  if (src.length > maxLength) return { src: src.slice(0, maxLength), truncated: true };
  return { src, truncated: false };
}

/**
 * Name and message only. `err.stack` is deliberately never read: formatting an error's stack makes
 * Chrome lose the error's origin, and it then reports rejections ("unhandledrejection") that it
 * would have muted for a cross-origin script — a visible change to the page.
 */
export function serializeError(err: unknown): { name: string; message: string; stack?: string } {
  try {
    if (err && typeof err === "object") {
      const e = err as any;
      return {
        name: typeof e.name === "string" ? e.name : "Error",
        message: scrubCardNumbers(typeof e.message === "string" ? e.message : safeString(err)),
      };
    }
    return { name: typeof err, message: scrubCardNumbers(safeString(err)) };
  } catch {
    return { name: "Error", message: "(unserializable error)" };
  }
}

function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "(unprintable)";
  }
}

export function serialize(value: unknown, options: SerializeOptions = {}): Serialized {
  const opts = { ...DEFAULTS, ...options };
  const seen: object[] = [];

  function walk(v: unknown, depth: number, key?: string, parentKey?: string): Serialized {
    if (key !== undefined && isCardKey(key, parentKey)) return { $t: "removed", why: "card data" };
    if (v === null) return null;
    switch (typeof v) {
      case "string": {
        const clean = scrubCardNumbers(v);
        return clean.length > opts.maxString
          ? clean.slice(0, opts.maxString) + `… [truncated, ${v.length} chars]`
          : clean;
      }
      case "number":
        return Number.isFinite(v) ? v : { $t: "number", v: String(v) };
      case "boolean":
        return v;
      case "undefined":
        return { $t: "undefined" };
      case "bigint":
        return { $t: "bigint", v: v.toString() };
      case "symbol":
        return { $t: "symbol", v: safeString(v) };
      case "function": {
        const original = opts.unwrap ? opts.unwrap(v as Function) : (v as Function);
        const { src, truncated } = functionSource(original, opts.maxFnSource);
        let name = "";
        try {
          name = typeof original.name === "string" ? original.name : "";
        } catch {
          /* ignore */
        }
        const marker: { [k: string]: Serialized } = { $t: "fn", name, src };
        if (truncated) marker.truncated = true;
        return marker;
      }
    }

    const obj = v as any;
    if (seen.indexOf(obj) !== -1) return { $t: "cycle" };

    try {
      if (isDomNode(obj)) return { $t: "el", desc: describeElement(obj) };
      if (typeof obj.window === "object" && obj.window === obj) return { $t: "window" };
    } catch {
      return { $t: "opaque", desc: "cross-origin object" };
    }

    let tag = "";
    try {
      tag = objToString.call(obj).slice(8, -1);
    } catch {
      tag = "Object";
    }

    if (tag === "Date") {
      try {
        return { $t: "date", v: (obj as Date).toISOString() };
      } catch {
        return { $t: "date", v: "Invalid Date" };
      }
    }
    if (tag === "RegExp") return { $t: "regexp", v: safeString(obj) };
    if (tag === "Error" || obj instanceof Error) return { $t: "error", ...serializeError(obj) };
    if (tag === "Promise") return { $t: "promise" };
    if (/^(Blob|File|FormData|ArrayBuffer|DataView|WeakMap|WeakSet|Response|Request|Headers)$/.test(tag)) {
      return { $t: "opaque", desc: tag };
    }
    if (/Array$/.test(tag) && tag !== "Array") {
      return { $t: "opaque", desc: `${tag}(${obj.length})` };
    }

    if (depth >= opts.maxDepth) return { $t: "max-depth", desc: tag };

    seen.push(obj);
    try {
      if (Array.isArray(obj)) {
        const out: Serialized[] = [];
        const n = Math.min(obj.length, opts.maxArray);
        for (let i = 0; i < n; i++) out.push(readAndWalk(obj, i, depth, key));
        if (obj.length > n) out.push({ $t: "more", count: obj.length - n });
        return out;
      }
      if (tag === "Map") {
        const entries: Serialized[] = [];
        let i = 0;
        for (const [k, val] of obj as Map<unknown, unknown>) {
          if (i++ >= opts.maxArray) break;
          entries.push([walk(k, depth + 1), walk(val, depth + 1, typeof k === "string" ? k : undefined, key)]);
        }
        return { $t: "map", entries };
      }
      if (tag === "Set") {
        const values: Serialized[] = [];
        let i = 0;
        for (const val of obj as Set<unknown>) {
          if (i++ >= opts.maxArray) break;
          values.push(walk(val, depth + 1));
        }
        return { $t: "set", values };
      }

      const out: { [k: string]: Serialized } = {};
      let keys: string[];
      try {
        keys = Object.keys(obj);
      } catch {
        return { $t: "opaque", desc: tag };
      }
      const n = Math.min(keys.length, opts.maxKeys);
      for (let i = 0; i < n; i++) {
        const k = keys[i];
        out[k] = readAndWalk(obj, k, depth, key);
      }
      if (keys.length > n) out.$more = keys.length - n;
      // A thenable that is not a native promise (e.g. zoid's ZalgoPromise).
      if (keys.length === 0 && typeof obj.then === "function") return { $t: "promise" };
      return out;
    } finally {
      seen.pop();
    }
  }

  function readAndWalk(obj: any, k: string | number, depth: number, parentKey?: string): Serialized {
    let child: unknown;
    try {
      child = obj[k];
    } catch (err) {
      return { $t: "throws", message: safeString((err as any)?.message ?? err) };
    }
    return walk(child, depth + 1, typeof k === "string" ? k : parentKey, typeof k === "string" ? parentKey : undefined);
  }

  try {
    return walk(value, 0);
  } catch (err) {
    return { $t: "unserializable", message: safeString((err as any)?.message ?? err) };
  }
}

/** Type guards and helpers for reading serialized trees on the analysis side. */
export function isMarker(v: Serialized | undefined, type?: string): v is { [k: string]: Serialized } {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    typeof (v as any).$t === "string" &&
    (type === undefined || (v as any).$t === type)
  );
}

export function isPlainSerialized(v: Serialized | undefined): v is { [k: string]: Serialized } {
  return typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as any).$t !== "string";
}

export function getPath(v: Serialized | undefined, path: string[]): Serialized | undefined {
  let cur: Serialized | undefined = v;
  for (const key of path) {
    if (!isPlainSerialized(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

export function asString(v: Serialized | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}
