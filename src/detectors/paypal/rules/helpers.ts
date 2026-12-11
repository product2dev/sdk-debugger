import type { Serialized } from "../../../shared/events";
import { getPath, isPlainSerialized } from "../../../shared/serialize";
import type { ComponentModel, Model, SdkLoad } from "../../../analysis/model";
import { formatFrame } from "../../../shared/stack";

export const DOCS = {
  configuration: "https://developer.paypal.com/sdk/js/v5/configuration/",
  reference: "https://developer.paypal.com/sdk/js/v5/reference/",
  v6Reference: "https://developer.paypal.com/sdk/js/reference/",
  payLater: "https://developer.paypal.com/v5/pay-later/reference",
  ordersApi: "https://developer.paypal.com/docs/api/orders/v2/",
  bestPractices: "https://developer.paypal.com/v5/checkout/one-time",
  cardFields: "https://developer.paypal.com/sdk/js/v5/reference/#link-cardfields",
  hostedFields: "https://developer.paypal.com/sdk/js/v1/reference",
  standalone: "https://developer.paypal.com/sdk/js/v5/reference/#link-standalonebuttons",
  performance: "https://developer.paypal.com/sdk/js/performance/",
};

/** A length of time for a sentence: `850 ms`, `4.6 s`. */
export function duration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

export function v5LoadsOf(model: Model): SdkLoad[] {
  return model.loads.filter((l) => l.parsed.generation === "v5");
}

/** Value of a v5 SDK URL param across the page's loads (first load that sets it), or the default. */
export function sdkParam(model: Model, name: string, fallback?: string): string | undefined {
  for (const load of v5LoadsOf(model)) {
    if (name in load.parsed.params) return load.parsed.params[name];
  }
  return fallback;
}

export function listParam(model: Model, name: string): string[] {
  const out = new Set<string>();
  for (const load of v5LoadsOf(model)) {
    const value = load.parsed.params[name];
    if (value) for (const v of value.split(",")) if (v.trim()) out.add(v.trim().toLowerCase());
  }
  return Array.from(out);
}

export function where(component: ComponentModel): string {
  return component.callSite ? `created at ${formatFrame(component.callSite)}` : "call site unknown";
}

export function isButtons(c: ComponentModel): boolean {
  return c.generation === "v5" && c.api === "Buttons";
}

export function isV6Session(c: ComponentModel): boolean {
  return c.generation === "v6" && /Session$|BillingAgreement/.test(c.api);
}

export interface OrderFacts {
  source: string;
  componentUid?: string;
  currencies: string[];
  intent?: string;
  userAction?: string;
}

function factsFromJson(value: unknown, source: string, componentUid?: string): OrderFacts | null {
  if (!value || typeof value !== "object") return null;
  const currencies = new Set<string>();
  let intent: string | undefined;
  let userAction: string | undefined;
  let budget = 400;
  const walk = (v: any, key: string | undefined, depth: number) => {
    if (budget-- <= 0 || depth > 8 || v === null || v === undefined) return;
    if (typeof v === "string") {
      if (key === "currency_code" && /^[A-Z]{3}$/.test(v)) currencies.add(v);
      else if (key === "intent" && !intent) intent = v;
      else if (key === "user_action" && !userAction) userAction = v;
      return;
    }
    if (typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const item of v.slice(0, 20)) walk(item, key, depth + 1);
      return;
    }
    for (const k of Object.keys(v)) walk(v[k], k, depth + 1);
  };
  walk(value, undefined, 0);
  if (currencies.size === 0 && !intent && !userAction) return null;
  return { source, componentUid, currencies: Array.from(currencies), intent, userAction };
}

/** Everything observable about the orders this page created: client-side payloads and captured bodies. */
export function observedOrders(model: Model): OrderFacts[] {
  const out: OrderFacts[] = [];
  for (const component of model.components) {
    for (const inv of component.invocations) {
      for (const action of inv.actionCalls) {
        if (action.path !== "order.create") continue;
        const facts = factsFromJson(action.args[0], `actions.order.create() in ${component.label} → ${inv.name}`, component.uid);
        if (facts) out.push(facts);
      }
      for (const call of inv.network) {
        for (const [label, body] of [["request", call.requestBody], ["response", call.responseBody]] as const) {
          if (!body) continue;
          try {
            const facts = factsFromJson(JSON.parse(body), `${label} body of ${call.method} ${call.url} (${inv.name})`, component.uid);
            if (facts) out.push(facts);
          } catch {
            /* not JSON */
          }
        }
      }
    }
  }
  return out;
}

export function configValue(component: ComponentModel, path: string[]): Serialized | undefined {
  return getPath(component.config, path);
}

export function configKeys(component: ComponentModel): string[] {
  return isPlainSerialized(component.config) ? Object.keys(component.config) : [];
}
