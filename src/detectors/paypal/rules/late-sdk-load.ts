import type { Evidence, Rule, RuleMatch, Severity } from "../../types";
import { sdkLoader } from "../../../analysis/model";
import { formatFrame } from "../../../shared/stack";
import { DOCS, duration } from "./helpers";

/** How long after the page's first paint a request for the SDK counts as late, and as clearly late. */
const LATE_MS = 1000;
const VERY_LATE_MS = 2000;
/** Used when the browser reported no paint or DOMContentLoaded time: measured from the page's start instead. */
const LATE_FROM_START_MS = 3000;
const VERY_LATE_FROM_START_MS = 4000;

const TOKEN_ATTRS = ["data-user-id-token", "data-client-token", "data-sdk-client-token"];

export const lateSdkLoad: Rule = {
  id: "late-sdk-load",
  severity: "warning",
  confidence: "medium",
  title: "PayPal SDK is requested late in the page load",
  description:
    'The page\'s own code has to download and run before it adds the PayPal SDK script, so the buttons cannot start loading until then. The SDK\'s address is normally the same for every visitor, so the request can start with the page instead: put the script tag in the HTML <head> with the async attribute (so it does not block the page), or keep the current code and add <link rel="preload" as="script"> for the same address plus <link rel="preconnect" href="https://www.paypal.com">. This is measured on one page load, with DevTools open; loading the SDK late is sometimes deliberate, to keep it out of the way of the page\'s own first paint.',
  docs: DOCS.performance,
  check({ model }) {
    if (!model.pageStartKnown) return [];
    const matches: RuleMatch[] = [];
    const seen = new Set<string>();
    for (const load of model.loads) {
      if (!load.isTop || load.parsed.generation === "unknown") continue;
      // Only the first load into a global: a later one is a reload, not the page's first request.
      const key = `${load.parsed.generation}|${load.parsed.namespace}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // After a route change without a reload there is no page start to measure from.
      if (load.insertedBy !== "dynamic" || load.softNavigation) continue;

      const sinceStart = load.t - model.startT;
      const paint = model.page.firstContentfulPaintT;
      const reference = paint ?? model.page.domContentLoadedT;
      const gap = reference !== undefined ? load.t - reference : undefined;
      if (gap !== undefined ? gap < LATE_MS : sinceStart < LATE_FROM_START_MS) continue;
      const veryLate = gap !== undefined ? gap >= VERY_LATE_MS : sinceStart >= VERY_LATE_FROM_START_MS;

      let when = `${duration(sinceStart)} after the page started loading`;
      if (gap !== undefined) when += `, ${duration(gap)} after ${paint !== undefined ? "its first contentful paint" : "DOMContentLoaded"}`;
      const evidence: Evidence[] = [{ label: "SDK script added", detail: when, loadId: load.id }];

      if (load.stack?.length) {
        evidence.push({ label: "Added by", detail: load.stack.slice(0, 3).map(formatFrame).join(" ← ") });
      }
      const loader = sdkLoader(model, load);
      if (loader.library !== "page") {
        evidence.push({
          label: "Loader",
          detail: `${loader.confidence === "likely" ? "probably " : ""}${loader.name}, which adds the script when the page's code calls it: a preload link for the same address starts the download sooner without changing that code`,
        });
      }
      const timing = model.timeToButton;
      if (timing && timing.loadId === load.id && timing.totalMs > 0) {
        const waiting = timing.phases.find((p) => p.id === "before-request")!;
        evidence.push({
          label: "Time to first button",
          detail: `${duration(timing.totalMs)}, of which ${duration(waiting.ms)} (${Math.round((waiting.ms / timing.totalMs) * 100)}%) passed before the SDK was requested`,
          componentUid: timing.componentUid,
        });
      }
      const token = TOKEN_ATTRS.find((name) => name in load.attrs);
      if (token) {
        evidence.push({
          label: "Needs a token",
          detail: `the script carries ${token}, which the page has to fetch before it can add the script. The token is an attribute, not part of the address, so a preload link still works; starting the token request earlier helps too`,
        });
      }
      let severity: Severity = veryLate ? "warning" : "info";
      if (load.afterInteraction) {
        severity = "info";
        evidence.push({
          label: "May be deliberate",
          detail: "the visitor had already clicked, tapped or typed before the script was added, so the page may load the SDK in response to an action (opening a cart, choosing PayPal) rather than on arrival",
        });
      }
      matches.push({
        message: `PayPal SDK is requested ${duration(sinceStart)} into the page load`,
        severity,
        confidence: load.afterInteraction ? "low" : undefined,
        evidence,
      });
    }
    return matches;
  },
};
