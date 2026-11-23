import type { Rule, RuleMatch } from "../../types";
import { renders, type ComponentModel, type MethodCall } from "../../../analysis/model";
import { DOCS, where } from "./helpers";

export const renderTarget: Rule = {
  id: "render-target",
  severity: "error",
  confidence: "high",
  title: "Problem with the render() container",
  description:
    "render() needs a container that exists and is visible at the moment it is called. A missing container makes render() reject; a hidden one can produce buttons with zero size. Rendering into the same container again without closing the previous instance stacks duplicate buttons — a common bug in single-page apps that re-run their setup code on every route or state change.",
  docs: DOCS.reference,
  check({ model }) {
    const matches: RuleMatch[] = [];
    const byContainer = new Map<string, { component: ComponentModel; call: MethodCall }[]>();

    for (const component of model.components) {
      for (const call of renders(component)) {
        const target = call.target;
        if (!target || target.kind === "none" || target.kind === "other") continue;
        if (!target.exists) {
          matches.push({
            message: `render() container ${target.selector} was not found (${component.label})`,
            evidence: [
              { label: `${component.label}.${call.method}("${target.selector}")`, detail: `${target.hiddenReason ?? "no element matched when render() was called"} — ${where(component)}`, componentUid: component.uid },
              ...(call.error ? [{ label: "render() rejected", detail: call.error.message }] : []),
            ],
          });
          continue;
        }
        if (target.visible === false) {
          matches.push({
            message: `render() container ${target.selector} was hidden (${component.label})`,
            severity: "warning",
            evidence: [
              { label: `${component.label}.${call.method}("${target.selector}")`, detail: `${target.hiddenReason} — ${where(component)}`, componentUid: component.uid },
            ],
          });
        }
        if (target.elementId !== undefined) {
          const key = `${component.frameId}|${component.api}|${call.method}|${target.elementId}`;
          const list = byContainer.get(key);
          if (list) list.push({ component, call });
          else byContainer.set(key, [{ component, call }]);
        }
      }
    }

    for (const list of byContainer.values()) {
      if (list.length < 2) continue;
      // An earlier instance that was closed before the next render is a deliberate re-render.
      let stacked = 0;
      for (let i = 0; i < list.length - 1; i++) {
        const prev = list[i];
        const next = list[i + 1];
        if (prev.component === next.component) stacked++;
        else if (!prev.component.methods.some((m) => m.method === "close" && m.t <= next.call.t)) stacked++;
      }
      const selector = list[0].call.target!.selector;
      const api = list[0].component.api;
      matches.push({
        message:
          stacked > 0
            ? `${api} rendered ${list.length} times into ${selector} without closing the previous instance`
            : `${api} re-rendered ${list.length} times into ${selector} (previous instances were closed)`,
        severity: stacked > 0 ? "warning" : "info",
        evidence: list.map(({ component, call }) => ({
          label: `${component.label}.${call.method}()`,
          detail: where(component),
          componentUid: component.uid,
        })),
      });
    }
    return matches;
  },
};
