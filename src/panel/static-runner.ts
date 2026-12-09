import type { CollectedScripts, Frame } from "../shared/events";
import { detectors } from "../detectors/registry";
import type { Model } from "../analysis/model";
import { analyzeSource, extractAtPosition, extractInlineScripts, findingForFrames, type ScriptSource, type StaticFinding } from "../analysis/static";
import { SourceMapStore, extractSourceMappingURL, initSourceMapWasm, type MapStatus, type OriginalLocation } from "../analysis/sourcemap";
import { prettyPrint } from "../analysis/pretty";

/**
 * Static analysis as run from the panel: gets the page's script sources (from DevTools when
 * available, otherwise by fetching them), extracts SDK-related code, loads source maps, and links
 * runtime call sites to the code they came from.
 */

export interface ScriptReport {
  url: string;
  bytes: number;
  status: "analyzed" | "skipped-vendor" | "not-relevant" | "unavailable" | "too-large";
  findings: number;
  map?: MapStatus;
  inline?: boolean;
}

export interface ComponentLink {
  findingId?: string;
  /** Original location of the call site, when the bundle has a reachable source map. */
  original?: OriginalLocation;
  /** Original locations for each frame of the creation stack. */
  frames: (OriginalLocation | null)[];
}

export interface RequestCode {
  /** Code of the functions on the way to the request, innermost first. */
  findingIds: string[];
  /** Original (source-mapped) location of each page frame of the request's stack. */
  frames: (OriginalLocation | null)[];
}

export interface StaticResult {
  /** Keyed by `<frameId>:<requestId>`: where in the page's code each callback request was made. */
  requestCode: Record<string, RequestCode>;
  findings: StaticFinding[];
  scripts: ScriptReport[];
  links: Record<string, ComponentLink>;
  ranAt: number;
  source: "devtools" | "fetch";
  error?: string;
}

const MAX_SCRIPT_BYTES = 12_000_000;
const contentCache = new Map<string, string | null>();
let wasmReady = false;

type Resource = chrome.devtools.inspectedWindow.Resource & { type?: string };

function getDevtoolsResources(): Promise<Resource[]> {
  return new Promise((resolve) => {
    try {
      if (typeof chrome === "undefined" || !chrome.devtools?.inspectedWindow?.getResources) return resolve([]);
      chrome.devtools.inspectedWindow.getResources((resources) => resolve(resources || []));
    } catch {
      resolve([]);
    }
  });
}

function resourceContent(resource: Resource): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      resource.getContent((content, encoding) => {
        if (typeof content !== "string") return resolve(null);
        if (encoding === "base64") {
          try {
            resolve(atob(content));
          } catch {
            resolve(null);
          }
        } else resolve(content);
      });
    } catch {
      resolve(null);
    }
  });
}

async function fetchText(url: string): Promise<string | null> {
  if (contentCache.has(url)) return contentCache.get(url)!;
  let text: string | null = null;
  try {
    // A plain GET of a URL the page already loaded; no credentials are sent.
    const res = await fetch(url, { credentials: "omit", cache: "force-cache" });
    if (res.ok) text = await res.text();
  } catch {
    text = null;
  }
  contentCache.set(url, text);
  return text;
}

async function collectFromPage(tabId: number): Promise<CollectedScripts | null> {
  try {
    // Asked through the service worker: a DevTools panel has no access to chrome.tabs.
    return ((await chrome.runtime.sendMessage({ type: "collect-scripts-for", tabId })) as CollectedScripts | null) ?? null;
  } catch {
    return null;
  }
}

/**
 * `live: false` is for a page the tab has since left (an earlier page of a recording): the tab's
 * current scripts are someone else's, so only the scripts its call stacks point at are read.
 */
export async function runStaticAnalysis(tabId: number, model: Model, options: { live?: boolean } = {}): Promise<StaticResult> {
  const live = options.live !== false;
  if (!wasmReady) {
    try {
      initSourceMapWasm(chrome.runtime.getURL("mappings.wasm"));
    } catch {
      /* already initialised, or running outside the extension */
    }
    wasmReady = true;
  }

  const resources = live ? await getDevtoolsResources() : [];
  const byUrl = new Map<string, Resource>();
  for (const r of resources) byUrl.set(r.url, r);
  const collected = live ? await collectFromPage(tabId) : null;
  const pageUrl = collected?.pageUrl || model.pageUrl;

  const getContent = async (url: string): Promise<string | null> => {
    const resource = byUrl.get(url);
    if (resource) {
      const content = await resourceContent(resource);
      if (content !== null) return content;
    }
    return fetchText(url);
  };

  const store = new SourceMapStore(getContent);
  const scripts: ScriptReport[] = [];
  const findings: StaticFinding[] = [];
  const contents = new Map<string, string>();

  // External scripts: everything the page has, plus anything a runtime stack trace points at.
  const urls = new Set<string>(collected?.external ?? []);
  for (const r of resources) if (r.type === "script" && /^https?:/.test(r.url)) urls.add(r.url);
  for (const c of model.components) for (const f of c.stack) if (/^https?:/.test(f.url) && f.url !== pageUrl) urls.add(f.url);

  const analyze = async (source: ScriptSource, report: ScriptReport) => {
    for (const detector of detectors) {
      const found = analyzeSource(source, detector);
      report.findings += found.length;
      findings.push(...found);
    }
    report.status = report.findings ? "analyzed" : "not-relevant";
  };

  for (const url of urls) {
    const report: ScriptReport = { url, bytes: 0, status: "unavailable", findings: 0 };
    scripts.push(report);
    if (detectors.some((d) => d.vendorScriptPatterns.some((re) => re.test(url)))) {
      report.status = "skipped-vendor";
      continue;
    }
    const content = await getContent(url);
    if (content === null) continue;
    report.bytes = content.length;
    if (content.length > MAX_SCRIPT_BYTES) {
      report.status = "too-large";
      continue;
    }
    contents.set(url, content);
    await analyze({ url, content }, report);
    const referenced = model.components.some((c) => c.stack.some((f) => f.url === url));
    if (report.findings || referenced) {
      report.map = extractSourceMappingURL(content) ? await store.load(url, content) : "no-comment";
    }
  }

  // Inline scripts. With the document's source we know where each script sits in the HTML, so
  // positions line up with stack traces; without it only the code itself is available.
  const documentResource = byUrl.get(pageUrl) ?? resources.find((r) => r.type === "document" && r.url.split("#")[0] === pageUrl.split("#")[0]);
  let inlineSources: ScriptSource[] = [];
  if (documentResource) {
    const html = await resourceContent(documentResource);
    if (html) inlineSources = extractInlineScripts(html, pageUrl);
  }
  if (inlineSources.length === 0 && collected) {
    inlineSources = collected.inline.map((s) => ({ url: `${pageUrl}#inline-script-${s.index + 1}`, content: s.text, inlineIndex: s.index }));
  }
  for (const source of inlineSources) {
    const report: ScriptReport = { url: source.url, bytes: source.content.length, status: "not-relevant", findings: 0, inline: true };
    await analyze(source, report);
    if (report.findings) scripts.push(report);
  }

  // When no pattern-based finding covers a component's call site (the SDK was called through an
  // alias, say), extract the function around the first stack frame in the page's own code.
  const isVendor = (url: string) => detectors.some((d) => d.vendorScriptPatterns.some((re) => re.test(url)));
  const extractCallSite = async (stack: Frame[], detectorId: string, label?: string): Promise<StaticFinding | undefined> => {
    const detector = detectors.find((d) => d.id === detectorId) ?? detectors[0];
    for (const frame of stack) {
      if (isVendor(frame.url)) continue;
      let source: ScriptSource | undefined;
      const inline = inlineSources.find((s) => {
        if (s.url.split("#")[0] !== frame.url.split("#")[0] || s.lineOffset === undefined) return false;
        const lines = s.content.split("\n").length;
        return frame.line >= s.lineOffset && frame.line < s.lineOffset + lines;
      });
      if (inline) source = inline;
      else if (/^https?:/.test(frame.url) && frame.url.split("#")[0] !== pageUrl.split("#")[0]) {
        const content = contents.get(frame.url) ?? (await getContent(frame.url));
        if (content && content.length <= MAX_SCRIPT_BYTES) source = { url: frame.url, content };
      }
      if (!source) continue;
      let found: StaticFinding | undefined;
      try {
        found = extractAtPosition(source, { line: frame.line, col: frame.col }, detector, { label });
      } catch {
        found = undefined;
      }
      if (!found) continue;
      const existing = findings.find((f) => f.id === found!.id);
      if (existing) return existing;
      findings.push(found);
      if (extractSourceMappingURL(source.content)) await store.load(source.url, source.content);
      return found;
    }
    return undefined;
  };

  // Link each runtime component to the code it was created from.
  const links: Record<string, ComponentLink> = {};
  for (const component of model.components) {
    const link: ComponentLink = { frames: component.stack.map((f: Frame) => store.resolveFrame(f)) };
    link.original = link.frames[0] ?? undefined;
    const finding = findingForFrames(findings, component.stack) ?? (await extractCallSite(component.stack, component.detector));
    if (finding) {
      link.findingId = finding.id;
      (finding.runtimeComponentUids ??= []).push(component.uid);
    }
    links[component.uid] = link;
  }

  // Requests made inside callbacks: the functions on the way to each one (createOrder → helper → fetch).
  const requestCode: Record<string, RequestCode> = {};
  let requestBudget = 40;
  for (const component of model.components) {
    for (const inv of component.invocations) {
      const callback = inv.name.split(".").pop()!;
      for (const call of inv.network) {
        if (!call.stack?.length || requestBudget-- <= 0) continue;
        const frames = call.stack.filter((f) => !isVendor(f.url)).slice(0, 4);
        const findingIds: string[] = [];
        for (const frame of frames) {
          const finding = findingForFrames(findings, [frame]) ?? (await extractCallSite([frame], component.detector, `request made during ${callback}`));
          if (!finding) continue;
          if (!findingIds.includes(finding.id)) findingIds.push(finding.id);
          if (!(finding.requestCallbacks ??= []).includes(callback)) finding.requestCallbacks.push(callback);
        }
        requestCode[`${component.frameId}:${call.requestId}`] = { findingIds, frames: frames.map((f) => store.resolveFrame(f)) };
      }
    }
  }

  // Original locations for findings.
  for (const finding of findings) {
    const original = store.originalRange(finding.scriptUrl, finding.start, finding.end);
    if (original) {
      finding.original = original;
      // Code that maps back into node_modules is a dependency, not the merchant's own code.
      const pkg = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(original.source);
      if (pkg && !finding.library) finding.library = pkg[1].replace(/^@paypal\//, "");
    }
  }

  // Pretty-print up front so exports contain readable code.
  await Promise.all(
    findings.map(async (f) => {
      f.pretty = await prettyPrint(f.code);
    }),
  );

  store.destroy();
  return {
    requestCode,
    findings,
    scripts,
    links,
    ranAt: Date.now(),
    source: resources.length ? "devtools" : "fetch",
    error: live && !collected && resources.length === 0 ? "Could not read the page's scripts. Reload the page with the inspector enabled." : undefined,
  };
}
