import type { Rule } from "../../types";
import { DOCS } from "./helpers";

export const sandboxInProduction: Rule = {
  id: "sandbox-in-production",
  severity: "error",
  confidence: "medium",
  title: "Sandbox PayPal SDK on what looks like a live site",
  description:
    "The page uses PayPal's sandbox environment, but its hostname does not look like a development or staging host. Buyers on a live site would be unable to pay with real accounts. (Whether a host is \"live\" is judged from its name, so check before raising it.)",
  docs: DOCS.configuration,
  check({ model, isProductionHost, pageUrl }) {
    if (!isProductionHost || model.env !== "sandbox") return [];
    let host = pageUrl;
    try {
      host = new URL(pageUrl).hostname;
    } catch {
      /* keep the URL */
    }
    return [
      {
        evidence: [
          { label: "Environment", detail: `sandbox — ${model.envReason}` },
          { label: "Page host", detail: host },
        ],
      },
    ];
  },
};
