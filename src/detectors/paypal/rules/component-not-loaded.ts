import type { Rule, RuleMatch } from "../../types";
import { DOCS, v5LoadsOf, where } from "./helpers";

const API_COMPONENT: Record<string, string> = {
  Buttons: "buttons",
  Marks: "marks",
  Messages: "messages",
  CardFields: "card-fields",
  HostedFields: "hosted-fields",
  getFundingSources: "funding-eligibility",
  isFundingEligible: "funding-eligibility",
  rememberFunding: "funding-eligibility",
};

export const componentNotLoaded: Rule = {
  id: "component-not-loaded",
  severity: "error",
  confidence: "high",
  title: "A component is used but not listed in components=",
  description:
    "Each SDK component must be listed in the script's components= parameter (only buttons is loaded by default). Code that uses a component that is not listed fails with \"paypal.X is not a function\" — or works only by accident because another script on the page loaded it.",
  docs: DOCS.configuration,
  check({ model, staticFindings }) {
    const loads = v5LoadsOf(model);
    if (loads.length === 0) return [];
    const loaded = new Set<string>();
    for (const load of loads) for (const c of load.parsed.components) loaded.add(c.toLowerCase());
    const listed = `components=${[...loaded].join(",")}`;
    const matches: RuleMatch[] = [];
    const flagged = new Set<string>();
    const flag = (component: string, match: RuleMatch) => {
      if (flagged.has(component)) return;
      flagged.add(component);
      matches.push(match);
    };

    for (const c of model.components) {
      if (c.generation !== "v5") continue;
      const needed = API_COMPONENT[c.api];
      if (!needed || loaded.has(needed)) continue;
      flag(needed, {
        message: `paypal.${c.api} is used but "${needed}" is not in components=`,
        severity: "warning",
        evidence: [
          { label: `${c.label} was created`, detail: where(c), componentUid: c.uid },
          { label: "SDK script", detail: listed },
        ],
      });
    }
    for (const call of model.apiCalls) {
      const needed = API_COMPONENT[call.name];
      if (!needed || loaded.has(needed)) continue;
      flag(needed, {
        message: `paypal.${call.name}() is used but "${needed}" is not in components=`,
        severity: "warning",
        evidence: [
          { label: `${call.namespace}.${call.name}() was called` },
          { label: "SDK script", detail: listed },
        ],
      });
    }
    if (!loaded.has("messages")) {
      const elements = model.domElements.filter((d) => d.kind === "message-attr");
      if (elements.length) {
        flag("messages", {
          message: 'data-pp-message elements are on the page but "messages" is not in components=',
          evidence: [
            ...elements.slice(0, 3).map((d) => ({ label: "Message element", detail: d.target.selector })),
            { label: "SDK script", detail: listed },
          ],
        });
      }
    }
    // Code that has not run — typically because the call threw.
    for (const finding of staticFindings ?? []) {
      if (finding.library) continue;
      for (const m of finding.matches) {
        const api = /^call:(\w+)/.exec(m.kind)?.[1];
        const needed = api ? API_COMPONENT[api] : undefined;
        if (!needed || loaded.has(needed)) continue;
        flag(needed, {
          message: `Bundle calls .${api}() but "${needed}" is not in components=`,
          // The code may be unreachable on this page, so this is a prompt to check rather than an error.
          severity: "warning",
          confidence: "medium",
          evidence: [
            { label: `${m.label} in bundle`, detail: `${finding.scriptUrl}:${m.line}:${m.col}`, findingId: finding.id },
            { label: "SDK script", detail: listed },
          ],
        });
      }
    }
    return matches;
  },
};
