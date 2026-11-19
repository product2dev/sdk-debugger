import type { Rule, RuleMatch } from "../../types";
import { DOCS, isButtons, observedOrders, sdkParam, v5LoadsOf } from "./helpers";

export const commitMismatch: Rule = {
  id: "commit-mismatch",
  severity: "warning",
  confidence: "low",
  title: "commit does not match the checkout flow",
  description:
    "commit=true (the default) shows \"Pay Now\" and tells the buyer the amount is final; commit=false shows \"Continue\" for flows with a review step on the merchant's site. PayPal's configuration page says the value must match the one used in the API call. This check compares it with the order's user_action when that is visible, and looks at what onApprove does — both are indirect, so treat a hit as a question to ask.",
  docs: DOCS.configuration,
  check({ model }) {
    if (v5LoadsOf(model).length === 0) return [];
    const commit = sdkParam(model, "commit", "true") !== "false";
    const explicit = sdkParam(model, "commit") !== undefined;
    const sdk = `commit=${commit}${explicit ? "" : " (default, not set in the URL)"}`;
    const matches: RuleMatch[] = [];

    for (const order of observedOrders(model)) {
      if (!order.userAction) continue;
      const action = order.userAction.toUpperCase();
      if ((commit && action === "CONTINUE") || (!commit && action === "PAY_NOW")) {
        matches.push({
          message: `SDK ${sdk.split(" ")[0]} but the order uses user_action ${action}`,
          confidence: "medium",
          evidence: [
            { label: "SDK script", detail: sdk },
            { label: "Order", detail: `user_action ${action} — seen in ${order.source}`, componentUid: order.componentUid },
          ],
        });
        return matches;
      }
    }

    // commit=true, but approval did nothing that looks like taking the payment.
    if (commit) {
      for (const component of model.components.filter(isButtons)) {
        const approvals = component.invocations.filter((i) => i.name === "onApprove" && i.outcome && i.outcome !== "threw" && i.outcome !== "rejected");
        if (approvals.length === 0) continue;
        const captured = approvals.some(
          (inv) =>
            inv.network.length > 0 ||
            inv.actionCalls.some((a) => /^(order\.(capture|authorize)|subscription\.)/.test(a.path)),
        );
        if (captured) continue;
        const redirected = approvals.some((inv) => inv.actionCalls.some((a) => a.path === "redirect"));
        matches.push({
          message: "commit=true (\"Pay Now\") but onApprove did not capture the payment",
          severity: "info",
          evidence: [
            { label: "SDK script", detail: sdk },
            {
              label: `${component.label} → onApprove`,
              detail: `ran ${approvals.length} time(s) with no network request and no capture${redirected ? "; it redirected, which suggests a review page" : ""}. If the buyer reviews the order after approval, commit=false is the matching setting.`,
              componentUid: component.uid,
            },
          ],
        });
      }
    }
    return matches;
  },
};
