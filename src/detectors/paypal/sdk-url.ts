import type { Generation } from "../../shared/events";
import type { ParamRow } from "../types";

/** See docs/sdk-surface.md for where each of these comes from. */

export const SDK_SCRIPT_PATTERNS: RegExp[] = [
  /^https?:\/\/(?:[\w-]+\.)*paypal\.com\/sdk\/js(?:[?#]|$)/i,
  /^https?:\/\/(?:[\w-]+\.)*paypal\.com\/web-sdk\/v6\/core(?:[?#]|$)/i,
];

export function isV6ScriptUrl(src: string): boolean {
  return /\/web-sdk\/v6\/core(?:[?#]|$)/i.test(src);
}

export function isPayPalSdkUrl(src: string): boolean {
  return SDK_SCRIPT_PATTERNS.some((re) => re.test(src));
}

export const SANDBOX_CLIENT_IDS = new Set(["sb", "test", "sandbox"]);

const DOCS_CFG = "https://developer.paypal.com/sdk/js/v5/configuration/";

interface ParamDoc {
  meaning: string;
  values?: (value: string) => string | undefined;
  deprecated?: string;
}

const list = (value: string) => value.split(",").map((v) => v.trim()).filter(Boolean);

export const QUERY_PARAM_DOCS: Record<string, ParamDoc> = {
  "client-id": {
    meaning: "The PayPal REST app (account) that sets up and settles the transaction.",
    values: (v) => (SANDBOX_CLIENT_IDS.has(v.toLowerCase()) ? `"${v}" is PayPal's shared sandbox test client.` : undefined),
  },
  "merchant-id": {
    meaning: "Merchant the transaction is for, used by partner and marketplace integrations.",
    values: (v) => (v === "*" ? "Several merchants: the list is in data-merchant-id." : undefined),
  },
  currency: { meaning: "Currency of the transaction. Defaults to USD. Must match the order." },
  intent: {
    meaning: "What happens on approval. Defaults to capture. Must match the intent of the order.",
    values: (v) =>
      ({
        capture: "Funds are captured immediately.",
        authorize: "Funds are authorized now and captured later.",
        subscription: "Used with vault=true for subscriptions.",
        tokenize: "Used with vault=true and createBillingAgreement to save a payment method.",
        sale: "Older API value, equivalent to capture.",
        order: "Older API value.",
      })[v.toLowerCase()],
  },
  components: {
    meaning: "Which SDK components are loaded. Defaults to buttons.",
    values: (v) => `Loads: ${list(v).join(", ")}.`,
  },
  vault: {
    meaning: "true shows only funding sources that can be saved (subscriptions, billing agreements).",
  },
  commit: {
    meaning: "Whether the buyer completes payment on PayPal.",
    values: (v) =>
      v === "false"
        ? 'Button says "Continue": the buyer returns to a review page and the amount may still change.'
        : 'Button says "Pay Now": the amount is final when the buyer approves.',
  },
  "enable-funding": {
    meaning: "Funding sources forced to be eligible.",
    values: (v) => `Enables: ${list(v).join(", ")}.`,
  },
  "disable-funding": {
    meaning: "Funding sources hidden from the buyer.",
    values: (v) => `Hides: ${list(v).join(", ")}.`,
  },
  "disable-card": {
    meaning: "Card brands hidden from the card button.",
    deprecated: "This parameter is deprecated.",
  },
  "buyer-country": {
    meaning: "Simulates a buyer country. Sandbox only: must not be passed in production.",
  },
  locale: { meaning: "Forces the language of the buttons instead of using the buyer's locale." },
  debug: { meaning: "Loads the larger debug build of the SDK. For testing only." },
  "integration-date": { meaning: "Pins SDK behaviour to a date for backward compatibility." },
  env: { meaning: "Internal PayPal parameter (not documented)." },
  "stage-host": { meaning: "Internal PayPal parameter (not documented)." },
  version: { meaning: "Internal PayPal parameter (not documented)." },
  "paypal-sdk-retry": { meaning: "Added by the paypal-js loader when it retries loading the script." },
};

export const ATTRIBUTE_DOCS: Record<string, ParamDoc & { secret?: boolean }> = {
  "data-namespace": { meaning: "The SDK is exposed under this global name instead of window.paypal." },
  "data-partner-attribution-id": { meaning: "BN code: attributes transactions to a partner or platform." },
  "data-page-type": { meaning: "Type of page (product-details, cart, checkout…), used for Pay Later messaging and analytics." },
  "data-client-token": { meaning: "Client token identifying the buyer (card fields / vault flows).", secret: true },
  "data-user-id-token": { meaning: "ID token identifying a returning buyer for saved payment methods.", secret: true },
  "data-sdk-client-token": { meaning: "SDK client token (undocumented).", secret: true },
  "data-csp-nonce": { meaning: "Content-Security-Policy nonce passed on to the SDK.", secret: true },
  nonce: { meaning: "Content-Security-Policy nonce.", secret: true },
  "data-sdk-integration-source": { meaning: "Tag saying which integration loaded the SDK (for example react-paypal-js, or BRAINTREE_WEB_SDK when Braintree's loadPayPalSDK() inserted the script)." },
  "data-client-metadata-id": { meaning: "Risk / fraud correlation id (undocumented)." },
  "data-merchant-id": { meaning: "List of merchant IDs when merchant-id=* is used." },
  "data-popups-disabled": { meaning: "Asks the SDK not to open popups (undocumented)." },
  "data-js-sdk-library": { meaning: "Set by the loader library that inserted the script (paypal-js or react-paypal-js)." },
  "data-react-paypal-script-id": { meaning: "Set by react-paypal-js's PayPalScriptProvider." },
  "data-loading-state": { meaning: "Set by the paypal-js v6 loader: pending, resolved or rejected." },
  "data-uid-auto": { meaning: "Written by the SDK itself to identify its script tag." },
  "data-uid": { meaning: "Identifier for the script tag." },
  async: { meaning: "The script does not block HTML parsing." },
  defer: { meaning: "The script runs after the document is parsed." },
  crossorigin: { meaning: "CORS mode for the script request." },
};

/**
 * braintree-web's `paypalCheckout.loadPayPalSDK()` tags the script it inserts with this value
 * (`BT_INTEGRATION_SOURCE` in braintree-web's paypal-checkout/constants.js).
 */
export const BRAINTREE_INTEGRATION_SOURCE = "BRAINTREE_WEB_SDK";

export interface ParsedSdkUrl {
  generation: Generation;
  host: string;
  path: string;
  params: Record<string, string>;
  /** Params that appear more than once in the URL. */
  repeated: string[];
  env: "sandbox" | "production" | "unknown";
  envReason: string;
  namespace: string;
  wrapper?: "paypal-js" | "react-paypal-js" | "braintree-web";
  components: string[];
}

export function parseSdkUrl(src: string, attrs: Record<string, string> = {}): ParsedSdkUrl {
  let host = "";
  let path = "";
  const params: Record<string, string> = {};
  const repeated: string[] = [];
  try {
    const url = new URL(src);
    host = url.hostname;
    path = url.pathname;
    url.searchParams.forEach((value, key) => {
      if (key in params && !repeated.includes(key)) repeated.push(key);
      params[key] = value;
    });
  } catch {
    /* leave empty */
  }

  const generation: Generation = isV6ScriptUrl(src) ? "v6" : /\/sdk\/js$/.test(path) ? "v5" : "unknown";
  const clientId = params["client-id"] ?? "";

  let env: ParsedSdkUrl["env"] = "unknown";
  let envReason = "";
  if (generation === "v6") {
    if (/sandbox\.paypal\.com$/i.test(host)) {
      env = "sandbox";
      envReason = "v6 script is served from the sandbox host";
    } else if (/^www\.paypal\.com$/i.test(host)) {
      env = "production";
      envReason = "v6 script is served from www.paypal.com";
    }
  } else if (SANDBOX_CLIENT_IDS.has(clientId.toLowerCase())) {
    env = "sandbox";
    envReason = `client-id "${clientId}" is PayPal's shared sandbox client`;
  } else if (/sandbox\.paypal\.com$/i.test(host)) {
    env = "sandbox";
    envReason = "script is served from the sandbox host";
  } else if (params.env === "sandbox") {
    env = "sandbox";
    envReason = "env=sandbox in the script URL";
  }

  const library = attrs["data-js-sdk-library"];
  let wrapper: ParsedSdkUrl["wrapper"];
  if (attrs["data-react-paypal-script-id"] || attrs["data-sdk-integration-source"] === "react-paypal-js" || library === "react-paypal-js") {
    wrapper = "react-paypal-js";
  } else if (attrs["data-sdk-integration-source"] === BRAINTREE_INTEGRATION_SOURCE) {
    wrapper = "braintree-web";
  } else if (library === "paypal-js" || "data-loading-state" in attrs) {
    wrapper = "paypal-js";
  }

  const components =
    generation === "v5" ? (params.components ? list(params.components) : ["buttons"]) : [];

  return {
    generation,
    host,
    path,
    params,
    repeated,
    env,
    envReason,
    namespace: attrs["data-namespace"] || "paypal",
    wrapper,
    components,
  };
}

/** Rows for the "SDK Load" table: every query param and attribute, with what it means. */
export function describeSdkLoad(src: string, attrs: Record<string, string>): ParamRow[] {
  const parsed = parseSdkUrl(src, attrs);
  const rows: ParamRow[] = [];
  for (const [name, value] of Object.entries(parsed.params)) {
    const doc = QUERY_PARAM_DOCS[name];
    const detail = doc?.values?.(value);
    rows.push({
      kind: "query",
      name,
      value,
      meaning: doc ? [doc.meaning, detail].filter(Boolean).join(" ") : "Not a documented SDK parameter.",
      note: doc?.deprecated ?? (parsed.repeated.includes(name) ? "Appears more than once in the URL; the last value is shown." : undefined),
    });
  }
  for (const [name, value] of Object.entries(attrs)) {
    const doc = ATTRIBUTE_DOCS[name.toLowerCase()];
    if (!doc && !name.startsWith("data-")) continue;
    rows.push({
      kind: "attribute",
      name,
      value,
      meaning: doc ? doc.meaning : "Not a documented SDK attribute.",
      secret: doc?.secret,
    });
  }
  return rows;
}

/** Defaults the SDK applies when a param is absent — shown so the table tells the whole story. */
export const V5_DEFAULTS: Record<string, string> = {
  currency: "USD",
  intent: "capture",
  components: "buttons",
  commit: "true",
  vault: "false",
};

export const SDK_DOCS = { configuration: DOCS_CFG };
