import type { Rule, RuleMatch } from "../../types";
import { renders } from "../../../analysis/model";
import { getPath } from "../../../shared/serialize";
import { DOCS, isButtons, where } from "./helpers";

export const standaloneEligibility: Rule = {
  id: "standalone-eligibility",
  severity: "warning",
  confidence: "high",
  title: "Standalone button rendered without an isEligible() check",
  description:
    "A button created with fundingSource is a single payment method (for example Venmo or Pay Later) that is not available to every buyer. PayPal's reference checks button.isEligible() before render(); without it, render() rejects for ineligible buyers and leaves an empty container.",
  docs: DOCS.standalone,
  check({ model }) {
    const matches: RuleMatch[] = [];
    for (const c of model.components) {
      if (!isButtons(c)) continue;
      const fundingSource = getPath(c.config, ["fundingSource"]);
      if (typeof fundingSource !== "string") continue;
      const firstRender = renders(c)[0];
      if (!firstRender) continue;
      const checked = c.methods.some((m) => m.method === "isEligible" && m.t <= firstRender.t);
      if (checked) continue;
      matches.push({
        message: `Standalone ${fundingSource} button is rendered without checking isEligible()`,
        evidence: [
          { label: `${c.label} (fundingSource: ${fundingSource})`, detail: where(c), componentUid: c.uid },
          { label: "render()", detail: `called into ${firstRender.target?.selector || "(unknown)"}${firstRender.outcome === "rejected" ? ` and rejected: ${firstRender.error?.message}` : ""}` },
        ],
      });
    }
    return matches;
  },
};
