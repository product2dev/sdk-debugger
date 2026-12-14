import type { Evidence, Rule, RuleMatch } from "../../types";
import { renders, type ComponentModel, type MethodCall, type Model } from "../../../analysis/model";
import { DOCS, configValue, duration, where } from "./helpers";

/** How close in time a visible render has to be to count as the shown copy of a hidden one. */
const COPY_WINDOW_MS = 2000;

/** Names that responsive helpers give the wrappers they show or hide by screen width. */
const BREAKPOINT_NAME = /fresnel|mobile|desktop|tablet|less-?than|greater-?than|d-none|hidden-|visible-|hide-for|show-for|(^|[^a-z])(xs|sm|md|lg|xl)([^a-z]|$)/i;

interface Rendered {
  component: ComponentModel;
  call: MethodCall;
}

/** The same kind of component rendered into a different, visible container at about the same time. */
function visibleCopy(model: Model, hidden: Rendered): Rendered | undefined {
  const funding = JSON.stringify(configValue(hidden.component, ["fundingSource"]));
  let best: Rendered | undefined;
  for (const component of model.components) {
    if (component === hidden.component || component.frameId !== hidden.component.frameId || component.api !== hidden.component.api) continue;
    if (JSON.stringify(configValue(component, ["fundingSource"])) !== funding) continue;
    for (const call of renders(component)) {
      const target = call.target;
      if (!target?.exists || target.visible !== true) continue;
      if (target.elementId !== undefined && target.elementId === hidden.call.target!.elementId) continue;
      const gap = Math.abs(call.t - hidden.call.t);
      if (gap > COPY_WINDOW_MS) continue;
      if (!best || gap < Math.abs(best.call.t - hidden.call.t)) best = { component, call };
    }
  }
  return best;
}

function sameCallSite(a: ComponentModel, b: ComponentModel): boolean {
  return !!a.callSite && !!b.callSite && a.callSite.url === b.callSite.url && a.callSite.line === b.callSite.line && a.callSite.col === b.callSite.col;
}

export const hiddenRender: Rule = {
  id: "hidden-render",
  severity: "warning",
  confidence: "high",
  title: "PayPal component is rendered into a hidden container",
  description:
    "render() does all of its work whether or not the container can be seen: the SDK builds the component's iframe, makes its requests and keeps its callbacks live. A hidden copy next to a visible one usually comes from a responsive layout that puts both the phone and the desktop version of the checkout in the page and hides one with CSS, so every visitor loads the button twice and sees it once. Render it once, into the container that is shown: choose the container with window.matchMedia, or call render() only from the branch of the layout that is displayed. A container that is hidden because it has not been opened yet (a drawer, a tab, an accordion) can also leave the buttons with zero size; call render() when it opens. This is the container's state at the moment render() was called: the page may have shown it later.",
  docs: DOCS.reference,
  check({ model }) {
    const matches: RuleMatch[] = [];
    for (const component of model.components) {
      for (const call of renders(component)) {
        const target = call.target;
        if (!target || target.kind === "none" || target.kind === "other") continue;
        if (!target.exists || target.visible !== false) continue;

        const reason = target.hiddenReason ?? "not visible";
        const evidence: Evidence[] = [
          { label: `${component.label}.${call.method}("${target.selector}")`, detail: `${reason} — ${where(component)}`, componentUid: component.uid },
        ];
        if (call.outcome === "resolved" && call.durationMs !== undefined) {
          evidence.push({ label: "Rendered anyway", detail: `render() resolved after ${duration(call.durationMs)}: the SDK built this ${component.api} although it could not be seen` });
        } else if (call.error) {
          evidence.push({ label: "render() failed", detail: call.error.message });
        }

        const copy = visibleCopy(model, { component, call });
        if (copy) {
          evidence.push({
            label: "Visible copy",
            detail: `${copy.component.label}.${copy.call.method}("${copy.call.target!.selector}") ${duration(Math.abs(copy.call.t - call.t))} ${copy.call.t >= call.t ? "later" : "earlier"}${sameCallSite(component, copy.component) ? ", created by the same line of code" : ""}`,
            componentUid: copy.component.uid,
          });
        }
        if (BREAKPOINT_NAME.test(reason)) {
          evidence.push({
            label: "Looks responsive",
            detail: "the element that hides it is named like a screen-width breakpoint wrapper, so a visitor on a different screen size would see this copy and not the other",
          });
        }
        matches.push({
          message: copy
            ? `${component.label} is rendered into a hidden container while ${copy.component.label} shows the same ${component.api === "Buttons" ? "button" : "component"}`
            : `render() container ${target.selector} was hidden (${component.label})`,
          evidence,
        });
      }
    }
    return matches;
  },
};
