import type { Rule, RuleMatch } from "../../types";
import type { ComponentModel } from "../../../analysis/model";
import { DOCS, isButtons, isV6Session, where } from "./helpers";

function has(component: ComponentModel, name: string): boolean {
  return component.callbacks.some((c) => c.name === name);
}

export const missingHandlers: Rule = {
  id: "missing-handlers",
  severity: "warning",
  confidence: "high",
  title: "No onError / onCancel handler",
  description:
    "Without onError the buyer sees nothing when PayPal or the merchant's server fails — the popup closes and the page looks unchanged. Without onCancel the merchant cannot react when a buyer closes the PayPal window (for example to restore the cart or show a message).",
  docs: DOCS.reference,
  check({ model }) {
    const matches: RuleMatch[] = [];
    const relevant = model.components.filter(
      (c) => isButtons(c) || isV6Session(c) || c.api === "CardFields" || c.api === "HostedFields",
    );
    const noError = relevant.filter((c) => !has(c, "onError"));
    const noCancel = relevant.filter((c) => (isButtons(c) || isV6Session(c)) && !has(c, "onCancel"));
    if (noError.length) {
      matches.push({
        message: `No onError handler on ${noError.map((c) => c.label).join(", ")}`,
        evidence: noError.map((c) => ({
          label: `${c.label} has no onError`,
          detail: `callbacks set: ${c.callbacks.map((cb) => cb.name).join(", ") || "none"} — ${where(c)}`,
          componentUid: c.uid,
        })),
      });
    }
    if (noCancel.length) {
      matches.push({
        message: `No onCancel handler on ${noCancel.map((c) => c.label).join(", ")}`,
        severity: "info",
        evidence: noCancel.map((c) => ({
          label: `${c.label} has no onCancel`,
          detail: `callbacks set: ${c.callbacks.map((cb) => cb.name).join(", ") || "none"} — ${where(c)}`,
          componentUid: c.uid,
        })),
      });
    }
    return matches;
  },
};
