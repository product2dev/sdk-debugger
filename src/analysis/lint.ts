import type { Issue, LintContext, Severity } from "../detectors/types";
import { detectors } from "../detectors/registry";
import { isProductionHost, type Model } from "./model";
import type { StaticFinding } from "./static";

const ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export interface LintOptions {
  staticFindings?: StaticFinding[];
  now?: number;
}

/** Runs every detector's rules over the model. A rule that throws is skipped, never fatal. */
export function runLint(model: Model, options: LintOptions = {}): Issue[] {
  const ctx: LintContext = {
    model,
    pageUrl: model.pageUrl,
    isProductionHost: isProductionHost(model.pageUrl),
    staticFindings: options.staticFindings?.filter((f) => f.relevance !== "weak"),
    now: options.now ?? Date.now(),
  };
  const issues: Issue[] = [];
  if (!model.detected) return issues;
  for (const detector of detectors) {
    for (const rule of detector.rules) {
      let matches;
      try {
        matches = rule.check(ctx);
      } catch {
        continue;
      }
      for (const match of matches) {
        issues.push({
          ruleId: rule.id,
          detector: detector.id,
          severity: match.severity ?? rule.severity,
          confidence: match.confidence ?? rule.confidence,
          title: match.message ?? rule.title,
          description: rule.description,
          docs: rule.docs,
          evidence: match.evidence,
        });
      }
    }
  }
  return issues.sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
}

export function countIssues(issues: Issue[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const issue of issues) counts[issue.severity]++;
  return counts;
}
