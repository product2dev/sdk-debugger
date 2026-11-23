import type { Rule, RuleMatch } from "../../types";
import { hasCallback } from "../../../analysis/model";
import { DOCS, v5LoadsOf, where } from "./helpers";

export const deprecatedApi: Rule = {
  id: "deprecated-api",
  severity: "warning",
  confidence: "high",
  title: "Deprecated or legacy PayPal API in use",
  description:
    "The integration uses an API that PayPal has deprecated or moved to a legacy reference. It still works, but it no longer receives new features and the replacement is the supported path.",
  docs: DOCS.reference,
  check({ model, staticFindings }) {
    const matches: RuleMatch[] = [];

    const hosted = model.components.filter((c) => c.api === "HostedFields");
    const hostedLoads = v5LoadsOf(model).filter((l) => l.parsed.components.includes("hosted-fields"));
    const hostedStatic = (staticFindings ?? []).filter((f) => !f.library && f.kinds.some((k) => k.startsWith("call:HostedFields")));
    if (hosted.length || hostedLoads.length || hostedStatic.length) {
      matches.push({
        message: "HostedFields is a legacy component — CardFields replaces it",
        evidence: [
          ...hosted.map((c) => ({ label: `${c.label} rendered`, detail: where(c), componentUid: c.uid })),
          ...hostedLoads.map((l) => ({ label: "components=hosted-fields in the SDK URL", detail: l.src, loadId: l.id })),
          ...hostedStatic.slice(0, 3).map((f) => ({ label: "HostedFields call in bundle", detail: `${f.scriptUrl}:${f.start.line}:${f.start.col}`, findingId: f.id })),
          { label: "Docs wording", detail: "PayPal's reference calls HostedFields \"legacy\" and links to an archived page; it does not use the word \"deprecated\"." },
        ],
      });
    }

    const shipping = model.components.filter((c) => hasCallback(c, "onShippingChange"));
    if (shipping.length) {
      matches.push({
        message: "onShippingChange is deprecated — use onShippingAddressChange and onShippingOptionsChange",
        evidence: shipping.map((c) => ({ label: `${c.label} sets onShippingChange`, detail: where(c), componentUid: c.uid })),
      });
    }

    const disableCard = v5LoadsOf(model).filter((l) => "disable-card" in l.parsed.params);
    if (disableCard.length) {
      matches.push({
        message: "disable-card is a deprecated SDK parameter",
        severity: "info",
        evidence: disableCard.map((l) => ({ label: `disable-card=${l.parsed.params["disable-card"]}`, detail: l.src, loadId: l.id })),
      });
    }
    return matches;
  },
};
