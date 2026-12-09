import type { CapturedPage, ErrorInfo, Frame, StoredEvent } from "../shared/events";
import { redactEvents, redactUrl } from "../shared/redact";
import { buildModel, type Model } from "../analysis/model";
import { runLint } from "../analysis/lint";
import { prettyPrint } from "../analysis/pretty";
import type { ReportInput } from "../analysis/report";
import type { Issue } from "../detectors/types";
import { runStaticAnalysis, type StaticResult } from "../panel/static-runner";
import { buildBundleFiles, bundleFilename, type BundleInput, type BundleNetwork, type BundlePage } from "./build";
import { zip } from "./zip";

/**
 * Gathers what a debug bundle needs and zips it. Shared by the popup (which loads this file only
 * when a bundle is asked for: it brings the code analysis with it) and the panel.
 */

/** Everything a report is written from, with callback sources pretty-printed. */
export async function makeReportInput(model: Model, issues: Issue[], staticResult: StaticResult | null, raw: boolean): Promise<ReportInput> {
  const prettySources: Record<string, string> = {};
  await Promise.all(
    model.components.flatMap((c) =>
      c.callbacks.map(async (cb) => {
        prettySources[`${c.uid}:${cb.name}`] = await prettyPrint(cb.source);
      }),
    ),
  );
  const callSites: ReportInput["callSites"] = {};
  for (const [uid, link] of Object.entries(staticResult?.links ?? {})) callSites[uid] = link.original;
  return {
    model,
    issues,
    findings: (staticResult?.findings ?? []).filter((f) => f.relevance !== "weak"),
    callSites,
    prettySources,
    redacted: !raw,
    generatedAt: new Date().toISOString(),
  };
}

const STATIC_TIMEOUT_MS = 20_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([work.catch(() => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}

const STACK_URL_RE = /https?:\/\/[^\s)]+/g;

/** A URL as it stands in a stack trace, possibly with `:line:col` after it. */
function redactStackUrl(text: string): string {
  const position = /(:\d+){1,2}$/.exec(text)?.[0] ?? "";
  return redactUrl(position ? text.slice(0, -position.length) : text) + position;
}

/**
 * Stack traces name the page's own address (for inline scripts), query string and all, and the
 * event redaction leaves them alone because the code analysis matches on them. Here the analysis
 * has already run on the raw capture, so they can go.
 */
function redactStacks(events: StoredEvent[]): StoredEvent[] {
  return events.map((event) => {
    // (A request's `error` is a plain message; the others carry a stack.)
    const { stack, error } = event as { stack?: Frame[]; error?: ErrorInfo | string };
    const errorStack = typeof error === "object" ? error.stack : undefined;
    if (!stack?.length && !errorStack) return event;
    const out: Record<string, unknown> = { ...event };
    if (stack) out.stack = stack.map((f) => ({ ...f, url: redactUrl(f.url) }));
    if (typeof error === "object" && errorStack) out.error = { ...error, stack: errorStack.replace(STACK_URL_RE, redactStackUrl) };
    return out as unknown as StoredEvent;
  });
}

/**
 * Analyses one captured page the way the panel does: the model, the code analysis and the checks.
 * `live` says the tab is still on this page, so its scripts can be read. The code analysis runs on
 * the capture as it was (it compares addresses); everything that goes into the bundle is built
 * from the redacted capture, unless `raw`.
 */
export async function analysePage(tabId: number, page: CapturedPage, raw: boolean, live: boolean): Promise<BundlePage> {
  const rawModel = buildModel(page.events, page.url);
  // Code analysis fetches the page's scripts; a bundle is still worth having if that is slow or fails.
  let staticResult = rawModel.detected ? await withTimeout(runStaticAnalysis(tabId, rawModel, { live }), STATIC_TIMEOUT_MS) : null;
  if (staticResult && !raw) {
    staticResult = { ...staticResult, findings: staticResult.findings.map((f) => ({ ...f, scriptUrl: redactUrl(f.scriptUrl) })) };
  }
  const events = raw ? page.events : redactStacks(redactEvents(page.events));
  const url = raw ? page.url : redactUrl(page.url);
  const model = raw ? rawModel : buildModel(events, url);
  const issues = runLint(model, { staticFindings: staticResult?.findings });
  return { url, events, input: await makeReportInput(model, issues, staticResult, raw) };
}

export interface RecordedBundleInput {
  tabId: number;
  /** The tab's address now: the last captured page is "live" only if the tab is still on it. */
  tabUrl?: string;
  pages: CapturedPage[];
  network?: BundleNetwork;
  raw: boolean;
  recording?: BundleInput["recording"];
  notes?: string[];
}

/** The bundle for a finished recording, as the popup saves it. */
export async function buildRecordedBundle(input: RecordedBundleInput): Promise<{ blob: Blob; filename: string; pages: number; detected: boolean }> {
  const captured = input.pages.filter((p) => p.events.length > 0);
  const pages: BundlePage[] = [];
  for (const [i, page] of captured.entries()) {
    const live = i === captured.length - 1 && !!input.tabUrl && input.tabUrl.split("#")[0] === page.url.split("#")[0];
    pages.push(await analysePage(input.tabId, page, input.raw, live));
  }
  return packBundle(
    {
    pages,
    network: input.network,
    redacted: !input.raw,
    generatedAt: new Date().toISOString(),
    extension: { name: chrome.runtime.getManifest().name, version: chrome.runtime.getManifest().version },
    userAgent: navigator.userAgent,
    recording: input.recording,
    notes: input.notes,
    },
    input.tabUrl,
  );
}

export async function packBundle(input: BundleInput, fallbackUrl?: string): Promise<{ blob: Blob; filename: string; pages: number; detected: boolean }> {
  const when = new Date(input.generatedAt);
  const last = input.pages[input.pages.length - 1];
  return {
    blob: await zip(buildBundleFiles(input), when),
    filename: bundleFilename(last?.url ?? fallbackUrl, when),
    pages: input.pages.length,
    detected: input.pages.some((p) => p.input.model.detected),
  };
}
