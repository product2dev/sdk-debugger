import type { StoredEvent } from "../shared/events";
import { countIssues } from "../analysis/lint";
import { buildJsonReport, buildMarkdownReport, type ReportInput } from "../analysis/report";
import type { ZipFile } from "./zip";

/**
 * The debug bundle: one .zip with everything the extension knows about a checkout, for sending to
 * the SDK team. Pure (no chrome.* calls); the popup and the panel gather the inputs.
 *
 *   manifest.json  what the bundle is and how it was made
 *   report.md      the integration report, to read first
 *   capture.json   the same report as data, plus the raw events it was built from
 *   network.har    the network log, with callback requests marked
 */

export const BUNDLE_FORMAT = 1;

/** One page of the recording, already analysed (and redacted, unless the bundle is raw). */
export interface BundlePage {
  url: string;
  events: StoredEvent[];
  input: ReportInput;
}

export interface BundleNetwork {
  /** `recording`: the extension's own recording. `devtools`: what DevTools had seen (no response bodies). */
  source: "recording" | "devtools";
  /** The .har file's text, whole or in pieces. */
  text: string | string[];
  requests: number;
  /** Requests marked with the PayPal callback that made them. */
  linked: number;
}

export interface BundleInput {
  pages: BundlePage[];
  network?: BundleNetwork;
  redacted: boolean;
  generatedAt: string;
  extension: { name: string; version: string };
  userAgent: string;
  recording?: { startedAt: number; ended?: string };
  notes?: string[];
}

const FILE_NOTES: Record<string, string> = {
  "report.md": "The integration report: summary, issues with their evidence, SDK loads, components, callbacks and code. Read this first.",
  "capture.json":
    "The report as data, one entry in `pages` per page of the recording, each with the raw `events` the inspector captured (every SDK call, callback run and callback request, in order).",
  "network.har":
    "The network log (HAR 1.2); opens in the Network tab of any browser's developer tools. Requests the page made inside a PayPal callback carry a `_paypalInspector` field naming the callback, the page (an index into capture.json's `pages`, from 1) and the component.",
};

function pageReport(pages: BundlePage[]): string {
  const detected = pages.filter((p) => p.input.model.detected);
  // With nothing detected anywhere, the last page's report says so.
  const shown = detected.length ? detected : pages.slice(-1);
  if (pages.length <= 1) return shown.map((p) => buildMarkdownReport(p.input)).join("\n");

  const lines = [`# Pages in this recording`, ""];
  pages.forEach((p, i) => {
    lines.push(`${i + 1}. ${p.input.model.pageUrl || p.url}${p.input.model.detected ? "" : " — no PayPal SDK seen"}`);
  });
  lines.push("", "A report follows for each page where the PayPal SDK was seen.", "");
  for (const p of shown) lines.push("---", "", `_Page ${pages.indexOf(p) + 1} of ${pages.length}_`, "", buildMarkdownReport(p.input));
  return lines.join("\n");
}

export function buildBundleFiles(input: BundleInput): ZipFile[] {
  const { pages, network, redacted } = input;
  const notes = [...(input.notes ?? [])];
  if (pages.length === 0) {
    notes.push("The inspector was not running on this site during the recording, so the bundle holds the network log only.");
  }
  if (network?.source === "devtools") {
    notes.push("The network log is what DevTools had seen since it was opened; it has no response bodies. Record from the extension's toolbar popup for a complete one.");
  }
  if (!network) notes.push("No network log was available.");
  notes.push(
    redacted
      ? "Tokens, credentials, cookies and personal details were removed. This is best effort (values are recognised by name or shape): look through the files before sharing them."
      : "NOT REDACTED: the files hold tokens, cookies and personal details exactly as they were sent. Share with care.",
  );

  const files: ZipFile[] = [];
  if (pages.length) {
    files.push({ name: "report.md", text: pageReport(pages) });
    files.push({
      name: "capture.json",
      text: JSON.stringify(
        {
          tool: input.extension.name,
          bundleFormat: BUNDLE_FORMAT,
          generatedAt: input.generatedAt,
          redacted,
          pages: pages.map((p, i) => ({
            index: i + 1,
            url: p.input.model.pageUrl || p.url,
            paypalDetected: p.input.model.detected,
            report: buildJsonReport(p.input),
            events: p.events,
          })),
        },
        null,
        1,
      ),
    });
  }
  if (network) files.push({ name: "network.har", text: network.text });

  const lastUrl = pages.length ? pages[pages.length - 1].input.model.pageUrl || pages[pages.length - 1].url : undefined;
  const manifest = {
    tool: input.extension.name,
    extensionVersion: input.extension.version,
    bundleFormat: BUNDLE_FORMAT,
    generatedAt: input.generatedAt,
    browser: input.userAgent,
    redacted,
    ...(input.recording
      ? { recording: { startedAt: new Date(input.recording.startedAt).toISOString(), ended: input.recording.ended } }
      : {}),
    ...(lastUrl ? { page: lastUrl } : {}),
    pages: pages.map((p, i) => ({
      index: i + 1,
      url: p.input.model.pageUrl || p.url,
      paypalDetected: p.input.model.detected,
      events: p.events.length,
      issues: countIssues(p.input.issues),
    })),
    ...(network
      ? { network: { source: network.source, requests: network.requests, linkedToCallbacks: network.linked, responseBodies: network.source === "recording" } }
      : {}),
    files: files.map((f) => ({ name: f.name, contents: FILE_NOTES[f.name] })),
    notes,
  };
  return [{ name: "manifest.json", text: JSON.stringify(manifest, null, 1) }, ...files];
}

/** `paypal-debug-example.com-20260102-030405.zip` */
export function bundleFilename(pageUrl: string | undefined, when: Date): string {
  let host = "page";
  try {
    host = new URL(pageUrl ?? "").hostname || host;
  } catch {
    /* keep default */
  }
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${when.getFullYear()}${p(when.getMonth() + 1)}${p(when.getDate())}-${p(when.getHours())}${p(when.getMinutes())}${p(when.getSeconds())}`;
  return `paypal-debug-${host.replace(/[^\w.-]/g, "_")}-${stamp}.zip`;
}
