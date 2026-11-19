import { globalRef } from "../../../shared/site";
import type { Rule, RuleMatch } from "../../types";
import type { SdkLoad } from "../../../analysis/model";
import { DOCS } from "./helpers";

const IGNORED_PARAMS = new Set(["paypal-sdk-retry", "cachebust"]);

function describe(load: SdkLoad): string {
  return `${load.insertedBy === "dynamic" ? "inserted by script" : "in the HTML"}${load.parsed.wrapper ? ` via ${load.parsed.wrapper}` : ""}`;
}

export const duplicateSdkLoad: Rule = {
  id: "duplicate-sdk-load",
  severity: "warning",
  confidence: "high",
  title: "PayPal SDK is loaded more than once",
  description:
    "Loading the SDK script more than once into the same global re-initialises it: the second load destroys the first one's components, and when the two scripts carry different parameters it is unclear which configuration the buttons actually use. Load it once, or give the second copy its own data-namespace.",
  docs: DOCS.configuration,
  check({ model }) {
    const matches: RuleMatch[] = [];
    const groups = new Map<string, SdkLoad[]>();
    for (const load of model.loads) {
      if (load.parsed.generation === "unknown") continue;
      const key = `${load.frameId}|${load.parsed.generation}|${load.parsed.namespace}`;
      const group = groups.get(key);
      if (group) group.push(load);
      else groups.set(key, [load]);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const names = new Set<string>();
      for (const load of group) for (const name of Object.keys(load.parsed.params)) if (!IGNORED_PARAMS.has(name)) names.add(name);
      const conflicts: string[] = [];
      for (const name of names) {
        const values = new Set(group.map((l) => l.parsed.params[name] ?? "(not set)"));
        if (values.size > 1) conflicts.push(`${name}: ${Array.from(values).join(" vs ")}`);
      }
      const clientIdConflict = conflicts.some((c) => c.startsWith("client-id:"));
      const namespace = group[0].parsed.namespace;
      matches.push({
        message: conflicts.length
          ? `PayPal SDK is loaded ${group.length} times with conflicting ${clientIdConflict ? "client IDs" : "parameters"}`
          : `PayPal SDK is loaded ${group.length} times into ${globalRef(namespace)}`,
        severity: conflicts.length ? "error" : "warning",
        evidence: [
          ...group.map((load, i) => ({ label: `Load ${i + 1} (${describe(load)})`, detail: load.src, loadId: load.id })),
          ...conflicts.map((c) => ({ label: "Conflicting parameter", detail: c })),
        ],
      });
    }
    return matches;
  },
};
