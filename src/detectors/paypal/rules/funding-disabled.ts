import type { Rule } from "../../types";
import { DOCS, listParam, v5LoadsOf } from "./helpers";

const NOTABLE: Record<string, string> = {
  paylater: "Pay Later",
  credit: "PayPal Credit",
  venmo: "Venmo",
  card: "debit / credit card",
};

export const fundingDisabled: Rule = {
  id: "funding-disabled",
  severity: "info",
  confidence: "high",
  title: "Funding sources are switched off with disable-funding",
  description:
    "The merchant has chosen to hide these payment methods. That is a legitimate configuration, not a bug — but hiding Pay Later, Venmo or cards usually costs conversion, so it is worth asking why.",
  docs: DOCS.configuration,
  check({ model }) {
    const disabled = listParam(model, "disable-funding").filter((f) => f in NOTABLE);
    if (disabled.length === 0) return [];
    const load = v5LoadsOf(model).find((l) => "disable-funding" in l.parsed.params);
    return [
      {
        message: `disable-funding hides ${disabled.map((f) => NOTABLE[f]).join(", ")}`,
        evidence: [{ label: "SDK script", detail: `disable-funding=${load?.parsed.params["disable-funding"]}`, loadId: load?.id }],
      },
    ];
  },
};
