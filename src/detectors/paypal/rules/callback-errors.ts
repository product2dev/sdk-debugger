import type { Rule, RuleMatch } from "../../types";
import { DOCS } from "./helpers";

const NEVER_RESOLVED_MS = 30_000;
/** Callbacks that legitimately stay pending while the buyer is in the PayPal window. */
const LONG_RUNNING = /^(onClick|onInit)$/;

export const callbackErrors: Rule = {
  id: "callback-errors",
  severity: "error",
  confidence: "high",
  title: "Errors while the integration ran",
  description:
    "Something failed while the SDK or the merchant's callbacks were running: a callback threw or its promise rejected, a request made from a callback failed, the SDK rejected a render, or a promise never settled. Each of these is a point where a buyer's checkout stops.",
  docs: DOCS.reference,
  check({ model, now }) {
    const matches: RuleMatch[] = [];

    for (const load of model.loads) {
      if (load.loaded === false) {
        matches.push({ message: "PayPal SDK script failed to load", evidence: [{ label: "Script", detail: load.src, loadId: load.id }] });
      }
    }

    for (const component of model.components) {
      if (component.createError) {
        matches.push({
          message: `${component.namespace}.${component.api}() threw`,
          evidence: [{ label: component.label, detail: component.createError.message, componentUid: component.uid }],
        });
      }
      for (const call of component.methods) {
        if (call.outcome !== "threw" && call.outcome !== "rejected") continue;
        matches.push({
          message: `${component.label}.${call.method}() ${call.outcome === "threw" ? "threw" : "rejected"}`,
          evidence: [{ label: `${component.label}.${call.method}()`, detail: call.error?.message, componentUid: component.uid }],
        });
      }

      const failures = component.invocations.filter((i) => i.outcome === "threw" || i.outcome === "rejected");
      const byName = new Map<string, typeof failures>();
      for (const inv of failures) {
        const list = byName.get(inv.name);
        if (list) list.push(inv);
        else byName.set(inv.name, [inv]);
      }
      for (const [name, list] of byName) {
        matches.push({
          message: `${name} ${list[0].outcome === "threw" ? "threw an error" : "returned a promise that rejected"} (${component.label})`,
          evidence: list.slice(0, 4).map((inv) => ({
            label: `${component.label} → ${name}`,
            detail: `${inv.error?.name ?? "Error"}: ${inv.error?.message ?? ""}`,
            componentUid: component.uid,
          })),
        });
      }

      const stuck = component.invocations.filter(
        (i) => !i.outcome && !LONG_RUNNING.test(i.name) && now - i.t > NEVER_RESOLVED_MS,
      );
      if (stuck.length) {
        matches.push({
          message: `${stuck[0].name} never finished (${component.label})`,
          severity: "warning",
          confidence: "medium",
          evidence: stuck.slice(0, 4).map((inv) => ({
            label: `${component.label} → ${inv.name}`,
            detail: `started ${Math.round((now - inv.t) / 1000)}s ago and its promise has not settled${inv.network.some((n) => !n.finished) ? "; a request it made is still pending" : ""}`,
            componentUid: component.uid,
          })),
        });
      }

      const failedRequests = [...component.invocations.flatMap((i) => i.network.map((n) => ({ n, name: i.name }))), ...component.network.map((n) => ({ n, name: n.callback ?? "" }))].filter(
        ({ n }) => n.finished && (n.error || (n.status !== undefined && n.status >= 400)),
      );
      if (failedRequests.length) {
        matches.push({
          message: `A request made during ${failedRequests[0].name || "a callback"} failed (${component.label})`,
          severity: "warning",
          evidence: failedRequests.slice(0, 5).map(({ n, name }) => ({
            label: `${n.method} ${n.url}`,
            detail: `${n.error ? n.error : `HTTP ${n.status}`} — during ${name}`,
            componentUid: component.uid,
          })),
        });
      }
    }
    return matches;
  },
};
