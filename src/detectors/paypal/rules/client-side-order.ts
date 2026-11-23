import type { Rule, RuleMatch } from "../../types";
import { DOCS, where } from "./helpers";

const SOURCE_RE = /\.order\s*\.\s*(create|capture|authorize)\s*\(/;

export const clientSideOrder: Rule = {
  id: "client-side-order",
  severity: "warning",
  confidence: "high",
  title: "Order is created or captured in the browser",
  description:
    "The integration calls actions.order.create() / actions.order.capture() in the browser instead of calling the merchant's server. The amount can then be changed by the buyer, the merchant has no server-side record tying the capture to their own order, and fulfilment depends on the buyer's browser staying open. PayPal's current v5 reference no longer documents these calls and every example creates and captures the order on the server. (The docs do not label them \"deprecated\".)",
  docs: DOCS.reference,
  check({ model, staticFindings }) {
    const matches: RuleMatch[] = [];
    const reported = new Set<string>();
    for (const component of model.components) {
      const calls = new Map<string, string>();
      for (const inv of component.invocations) {
        for (const action of inv.actionCalls) {
          if (/^order\.(create|capture|authorize)$/.test(action.path)) calls.set(action.path, inv.name);
        }
      }
      if (calls.size) {
        reported.add(component.uid);
        matches.push({
          message: `Order is ${[...calls.keys()].map((p) => p.split(".")[1] + "d").join(" and ")} in the browser (${component.label})`,
          evidence: [
            ...[...calls].map(([path, callback]) => ({
              label: `actions.${path}() was called`,
              detail: `inside ${callback} — ${where(component)}`,
              componentUid: component.uid,
            })),
          ],
        });
        continue;
      }
      const hits = component.callbacks.filter((cb) => SOURCE_RE.test(cb.source));
      if (hits.length) {
        reported.add(component.uid);
        matches.push({
          message: `Callback source calls actions.order.* in the browser (${component.label})`,
          confidence: "medium",
          evidence: hits.map((cb) => ({
            label: `${cb.name} contains ${SOURCE_RE.exec(cb.source)![0].replace(/\s+/g, "")}…)`,
            detail: `Not yet seen running — ${where(component)}`,
            componentUid: component.uid,
            code: cb.source.slice(0, 600),
          })),
        });
      }
    }
    // Static-only evidence, for code that has not run (or whose callbacks are hidden behind a wrapper).
    if (matches.length === 0 && staticFindings) {
      const findings = staticFindings.filter(
        (f) => !f.library && f.kinds.some((k) => /^client-order:order\.(create|capture|authorize)$/.test(k)),
      );
      if (findings.length) {
        matches.push({
          message: "Bundle contains actions.order.create() / capture() calls",
          confidence: "medium",
          evidence: findings.slice(0, 5).map((f) => ({
            label: f.matches.filter((m) => m.kind.startsWith("client-order:")).map((m) => m.label).join(", "),
            detail: `${f.scriptUrl}:${f.start.line}:${f.start.col}`,
            findingId: f.id,
          })),
        });
      }
    }
    return matches;
  },
};
