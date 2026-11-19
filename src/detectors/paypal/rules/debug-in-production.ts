import type { Rule } from "../../types";
import { DOCS } from "./helpers";

export const debugInProduction: Rule = {
  id: "debug-in-production",
  severity: "warning",
  confidence: "medium",
  title: "debug=true on what looks like a live site",
  description:
    "debug=true loads a much larger, unminified build of the SDK that is meant for testing. On a live site it slows down the page for every buyer.",
  docs: DOCS.configuration,
  check({ model, isProductionHost }) {
    if (!isProductionHost) return [];
    return model.loads
      .filter((l) => l.parsed.params.debug === "true")
      .map((l) => ({ evidence: [{ label: "SDK script", detail: l.src, loadId: l.id }] }));
  },
};

export const buyerCountryInProduction: Rule = {
  id: "buyer-country-in-production",
  severity: "warning",
  confidence: "medium",
  title: "buyer-country is set outside the sandbox",
  description:
    "buyer-country simulates a buyer's country and only works in the sandbox. PayPal's documentation says not to pass it in production.",
  docs: DOCS.configuration,
  check({ model, isProductionHost }) {
    if (!(model.env === "production" || (isProductionHost && model.env !== "sandbox"))) return [];
    return model.loads
      .filter((l) => "buyer-country" in l.parsed.params)
      .map((l) => ({
        evidence: [
          { label: "SDK script", detail: l.src, loadId: l.id },
          { label: "buyer-country", detail: l.parsed.params["buyer-country"] },
        ],
      }));
  },
};
