import type { Rule, RuleMatch } from "../../types";
import { DOCS, observedOrders, sdkParam, v5LoadsOf } from "./helpers";

/** Older intent names that mean the same thing as the current ones. */
const INTENT_ALIASES: Record<string, string> = { sale: "capture", order: "authorize" };
const norm = (intent: string) => {
  const lower = intent.toLowerCase();
  return INTENT_ALIASES[lower] ?? lower;
};

export const currencyIntentMismatch: Rule = {
  id: "currency-intent-mismatch",
  severity: "error",
  confidence: "high",
  title: "SDK currency or intent does not match the order",
  description:
    "The currency and intent in the SDK script URL must match the order that is actually created. A mismatch makes the buttons show the wrong funding options or fail at approval with an error such as \"Expected intent=capture to be passed to SDK\".",
  docs: DOCS.configuration,
  check({ model }) {
    if (v5LoadsOf(model).length === 0) return [];
    const sdkCurrency = (sdkParam(model, "currency", "USD") as string).toUpperCase();
    const sdkIntent = norm(sdkParam(model, "intent", "capture") as string);
    const currencyExplicit = sdkParam(model, "currency") !== undefined;
    const intentExplicit = sdkParam(model, "intent") !== undefined;
    const matches: RuleMatch[] = [];
    const seen = new Set<string>();
    for (const order of observedOrders(model)) {
      const wrongCurrency = order.currencies.filter((c) => c !== sdkCurrency);
      if (wrongCurrency.length) {
        const key = `c|${wrongCurrency.join()}`;
        if (!seen.has(key)) {
          seen.add(key);
          matches.push({
            message: `Order currency ${wrongCurrency.join(", ")} does not match the SDK's currency ${sdkCurrency}`,
            evidence: [
              { label: "SDK script", detail: `currency=${sdkCurrency}${currencyExplicit ? "" : " (default, not set in the URL)"}` },
              { label: "Order", detail: `currency_code ${order.currencies.join(", ")} — seen in ${order.source}`, componentUid: order.componentUid },
            ],
          });
        }
      }
      if (order.intent && norm(order.intent) !== sdkIntent && sdkIntent !== "subscription" && sdkIntent !== "tokenize") {
        const key = `i|${order.intent}`;
        if (!seen.has(key)) {
          seen.add(key);
          matches.push({
            message: `Order intent ${order.intent} does not match the SDK's intent ${sdkIntent}`,
            evidence: [
              { label: "SDK script", detail: `intent=${sdkIntent}${intentExplicit ? "" : " (default, not set in the URL)"}` },
              { label: "Order", detail: `intent ${order.intent} — seen in ${order.source}`, componentUid: order.componentUid },
            ],
          });
        }
      }
    }
    return matches;
  },
};
