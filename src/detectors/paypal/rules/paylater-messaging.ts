import type { Rule, RuleMatch } from "../../types";
import { getPath } from "../../../shared/serialize";
import { DOCS, isButtons, listParam, v5LoadsOf, where } from "./helpers";

export const payLaterMessaging: Rule = {
  id: "paylater-messaging",
  severity: "info",
  confidence: "low",
  title: "Pay Later messaging",
  description:
    "Pay Later messages tell buyers they can pay in instalments before they reach checkout. PayPal's reference marks the amount as \"strongly recommended\" (without it the message is generic) and uses the page type for analytics. Messaging may live on other pages of the site, so a missing message here is a prompt to check, not a defect.",
  docs: DOCS.payLater,
  check({ model }) {
    if (!model.detected) return [];
    const matches: RuleMatch[] = [];
    const messageComponents = model.components.filter(
      (c) => c.api === "Messages" || c.api === "createPayPalMessages",
    );
    const messageElements = model.domElements.filter(
      (d) => d.kind === "message-attr" || d.tag === "paypal-message",
    );
    const buttonMessages = model.components.filter((c) => isButtons(c) && getPath(c.config, ["message"]) !== undefined);
    const hasMessaging = messageComponents.length + messageElements.length + buttonMessages.length > 0;

    if (!hasMessaging) {
      const payLaterOff = listParam(model, "disable-funding").includes("paylater");
      const hasCheckout = model.components.some((c) => isButtons(c) || /Session$/.test(c.api));
      if (hasCheckout && !payLaterOff) {
        matches.push({
          message: "No Pay Later messaging found on this page",
          evidence: [
            { label: "Looked for", detail: "paypal.Messages(), data-pp-message elements, the Buttons message option, v6 createPayPalMessages() and <paypal-message>" },
          ],
        });
      }
      return matches;
    }

    const scriptPageType = model.loads.some((l) => l.attrs["data-page-type"]);
    const v6PageType = model.components.some((c) => c.api === "createInstance" && getPath(c.config, ["pageType"]) !== undefined);
    const missingPageType = [
      ...messageComponents
        .filter((c) => c.api === "Messages" && getPath(c.config, ["pageType"]) === undefined && getPath(c.config, ["placement"]) === undefined)
        .map((c) => ({ label: `${c.label} has no pageType`, detail: where(c), componentUid: c.uid })),
      ...messageElements
        .filter((d) => d.kind === "message-attr" && !d.attrs["data-pp-pagetype"] && !d.attrs["data-pp-placement"])
        .map((d) => ({ label: "Message element has no data-pp-pageType", detail: d.target.selector })),
    ];
    if (missingPageType.length && !scriptPageType && !v6PageType && v5LoadsOf(model).length) {
      matches.push({
        message: "Pay Later message has no page type",
        confidence: "medium",
        evidence: [
          ...missingPageType,
          { label: "SDK script", detail: "no data-page-type attribute" },
        ],
      });
    }

    const missingAmount = [
      ...messageComponents
        .filter((c) => c.api === "Messages" && getPath(c.config, ["amount"]) === undefined)
        .map((c) => ({ label: `${c.label} has no amount`, detail: where(c), componentUid: c.uid })),
      ...messageElements
        .filter((d) => (d.kind === "message-attr" && !d.attrs["data-pp-amount"]) || (d.tag === "paypal-message" && !d.attrs.amount))
        .map((d) => ({ label: "Message element has no amount", detail: d.target.selector })),
    ];
    if (missingAmount.length) {
      matches.push({
        message: "Pay Later message has no amount",
        confidence: "medium",
        evidence: missingAmount,
      });
    }
    return matches;
  },
};
