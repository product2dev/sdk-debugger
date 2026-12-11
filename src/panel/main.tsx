import { render } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { DEFAULT_SETTINGS, type PanelPortMessage, type Settings, type StoredEvent } from "../shared/events";
import { redactEvents } from "../shared/redact";
import { buildModel } from "../analysis/model";
import { countIssues, runLint } from "../analysis/lint";
import { buildJsonReport, buildMarkdownReport, type ReportInput } from "../analysis/report";
import { runStaticAnalysis, type StaticResult } from "./static-runner";
import { CodeTab, ComponentsTab, IssuesTab, SdkLoadTab, SummaryTab, TimelineTab, type Focus, type TabId, type ViewProps } from "./tabs";
import { copyText, downloadBlob, downloadText } from "./ui";
import { originPattern } from "../shared/site";
import { harFilename, type Har } from "../har/build";
import { redactHar } from "../har/redact";
import { linkHarToCallbacks } from "../har/link";
import { analysePage, makeReportInput, packBundle, redactForExport } from "../bundle/collect";
import type { BundleNetwork } from "../bundle/build";

const inDevtools = typeof chrome !== "undefined" && !!chrome.devtools?.inspectedWindow;
const tabId: number | undefined = inDevtools
  ? chrome.devtools.inspectedWindow.tabId
  : Number(new URLSearchParams(location.search).get("tabId")) || undefined;

document.documentElement.dataset.theme =
  inDevtools && chrome.devtools.panels.themeName === "default" ? "light" : "dark";

const TABS: { id: TabId; label: string }[] = [
  { id: "summary", label: "Summary" },
  { id: "sdk", label: "SDK Load" },
  { id: "components", label: "Components" },
  { id: "timeline", label: "Timeline" },
  { id: "code", label: "Code" },
  { id: "issues", label: "Issues" },
];

function useCapture(): { url: string; events: StoredEvent[]; connected: boolean; clear: () => void } {
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const portRef = useRef<chrome.runtime.Port | null>(null);

  useEffect(() => {
    if (tabId === undefined) return;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      if (closed) return;
      let port: chrome.runtime.Port;
      try {
        port = chrome.runtime.connect({ name: "ppi-panel" });
      } catch {
        retry = setTimeout(connect, 1000);
        return;
      }
      portRef.current = port;
      port.onMessage.addListener((message: PanelPortMessage) => {
        if (message.type === "snapshot") {
          setConnected(true);
          setUrl(message.url);
          setEvents(message.events);
        } else if (message.type === "events") {
          setEvents((prev) => prev.concat(message.events));
        } else if (message.type === "reset") {
          setUrl(message.url);
          setEvents([]);
        }
      });
      port.onDisconnect.addListener(() => {
        // The service worker was stopped; it restores its buffer when it wakes up again.
        portRef.current = null;
        setConnected(false);
        retry = setTimeout(connect, 500);
      });
      port.postMessage({ type: "init", tabId });
    };
    connect();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      portRef.current?.disconnect();
    };
  }, []);

  const clear = useCallback(() => {
    portRef.current?.postMessage({ type: "clear" });
    setEvents([]);
  }, []);

  return { url, events, connected, clear };
}

function useSettings(): [Settings, (patch: Partial<Settings>) => void] {
  const [settings, setSettings] = useState<Settings>({ ...DEFAULT_SETTINGS });
  useEffect(() => {
    chrome.storage.local.get("settings").then((stored) => setSettings({ ...DEFAULT_SETTINGS, ...((stored.settings as Partial<Settings>) || {}) }));
  }, []);
  const update = useCallback((patch: Partial<Settings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      void chrome.storage.local.set({ settings: next });
      return next;
    });
  }, []);
  return [settings, update];
}

function App() {
  const { url, events, connected, clear } = useCapture();
  const [settings, updateSettings] = useSettings();
  const [raw, setRaw] = useState(false);
  const [tab, setTab] = useState<TabId>("summary");
  const [focus, setFocus] = useState<Focus>(null);
  const [staticResult, setStaticResult] = useState<StaticResult | null>(null);
  const [staticBusy, setStaticBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [exportNote, setExportNote] = useState("");
  const busyRef = useRef(false);
  const rerunRef = useRef(false);

  // Redaction happens before anything is modelled, so every view and export shares it.
  const viewEvents = useMemo(() => (raw ? events : redactEvents(events)), [events, raw]);
  const model = useMemo(() => buildModel(viewEvents, url), [viewEvents, url]);
  const issues = useMemo(() => runLint(model, { staticFindings: staticResult?.findings, now }), [model, staticResult, now]);
  const counts = countIssues(issues);
  const modelRef = useRef(model);
  modelRef.current = model;

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);

  const runStatic = useCallback(async () => {
    if (tabId === undefined) return;
    if (busyRef.current) {
      rerunRef.current = true;
      return;
    }
    busyRef.current = true;
    setStaticBusy(true);
    try {
      setStaticResult(await runStaticAnalysis(tabId, modelRef.current));
    } catch (err) {
      setStaticResult({ requestCode: {}, findings: [], scripts: [], links: {}, ranAt: Date.now(), source: "fetch", error: String((err as Error)?.message ?? err) });
    } finally {
      busyRef.current = false;
      setStaticBusy(false);
      if (rerunRef.current) {
        rerunRef.current = false;
        void runStatic();
      }
    }
  }, []);

  // Re-run static analysis when a new page loads or new components appear.
  const staticKey = model.detected ? `${url}|${model.loads.length}|${model.components.length}` : "";
  useEffect(() => {
    if (!staticKey) {
      setStaticResult(null);
      return;
    }
    const timer = setTimeout(() => void runStatic(), 1200);
    return () => clearTimeout(timer);
  }, [staticKey, runStatic]);

  const go = useCallback((next: TabId, nextFocus: Focus = null) => {
    setTab(next);
    setFocus(nextFocus);
  }, []);

  // Exports are written from a copy that is redacted further than the view: the page's address and
  // the addresses in stack traces stay as they are on screen, because the code analysis matches on them.
  const buildReportInput = (): Promise<ReportInput> => {
    if (raw) return makeReportInput(model, issues, staticResult, true);
    const safe = redactForExport(viewEvents, url, staticResult);
    return makeReportInput(safe.model, runLint(safe.model, { staticFindings: safe.staticResult?.findings, now }), safe.staticResult, false);
  };

  const doExport = async (format: "md" | "json", action: "copy" | "download") => {
    const input = await buildReportInput();
    const text = format === "md" ? buildMarkdownReport(input) : JSON.stringify(buildJsonReport(input), null, 2);
    let host = "page";
    try {
      host = new URL(model.pageUrl).hostname;
    } catch {
      /* keep default */
    }
    if (action === "copy") {
      const ok = await copyText(text);
      setExportNote(ok ? `${format === "md" ? "Markdown" : "JSON"} report copied` : "Copy failed — use Download instead");
    } else {
      downloadText(`paypal-integration-${host}.${format}`, text, format === "md" ? "text/markdown" : "application/json");
      setExportNote("Report downloaded");
    }
    setTimeout(() => setExportNote(""), 2500);
  };

  // The network log DevTools itself has been keeping for this tab. Needs no extra permission, but
  // only covers requests made since DevTools was opened and has no response bodies.
  const canDownloadHar = inDevtools && typeof chrome.devtools.network?.getHAR === "function";
  const downloadHar = () => {
    chrome.devtools.network.getHAR((log) => {
      const har = { log } as unknown as Har;
      const entries = har.log?.entries ?? [];
      if (entries.length === 0) {
        setExportNote("No requests seen yet — reload the page with DevTools open, then try again");
      } else {
        const pageUrl = model.pageUrl || har.log.pages?.[0]?.title || entries[0].request.url;
        downloadText(harFilename(pageUrl, new Date()), JSON.stringify(raw ? har : redactHar(har), null, 1), "application/json");
        setExportNote(`Network log downloaded (${entries.length} requests${raw ? ", not redacted" : ""})`);
      }
      setTimeout(() => setExportNote(""), 4000);
    });
  };

  // Everything in one .zip: the report, the events behind it and the network log DevTools has.
  const downloadBundle = async () => {
    setExportNote("Building the debug bundle…");
    try {
      // Analysed afresh rather than taken from the view, so the page's address is redacted too.
      const analysed = await analysePage(tabId!, { url, events }, raw, true);
      let network: BundleNetwork | undefined;
      if (canDownloadHar) {
        const har = await new Promise<Har>((resolve) => chrome.devtools.network.getHAR((log) => resolve({ log } as unknown as Har)));
        if (har.log?.entries?.length) {
          // Linked before redaction, while the URLs on both sides are still as they were sent.
          const linked = linkHarToCallbacks(har, [events]);
          network = { source: "devtools", text: JSON.stringify(raw ? har : redactHar(har), null, 1), requests: har.log.entries.length, linked };
        }
      }
      const bundle = await packBundle({
        pages: [analysed],
        network,
        redacted: !raw,
        generatedAt: analysed.input.generatedAt,
        extension: { name: chrome.runtime.getManifest().name, version: chrome.runtime.getManifest().version },
        userAgent: navigator.userAgent,
      });
      downloadBlob(bundle.filename, bundle.blob);
      setExportNote(`Debug bundle downloaded${raw ? " (not redacted)" : ""}`);
    } catch (err) {
      setExportNote(`Could not build the bundle: ${String((err as Error)?.message ?? err)}`);
    }
    setTimeout(() => setExportNote(""), 4000);
  };

  // Hooks for the end-to-end tests (and handy from the console).
  useEffect(() => {
    (window as any).__ppi = {
      model,
      issues,
      staticResult,
      events,
      markdown: async () => buildMarkdownReport(await buildReportInput()),
      json: async () => buildJsonReport(await buildReportInput()),
    };
  });

  // Start (or stop) inspecting an embedded frame's site. Asks Chrome for access to that one site.
  const inspectSite = async (site: string, on: boolean): Promise<string | undefined> => {
    if (tabId === undefined) return "No tab to act on.";
    try {
      if (on) {
        const origins = [originPattern(site)];
        const granted = (await chrome.permissions.contains({ origins })) || (await chrome.permissions.request({ origins }));
        if (!granted) return "Permission was not granted, so nothing changed.";
      }
      await chrome.runtime.sendMessage(on ? { type: "enable", origin: site, tabId } : { type: "disable", origin: site, tabId });
      return undefined;
    } catch (err) {
      return `Could not change this from the panel: ${String((err as Error)?.message ?? err)}`;
    }
  };
  const props: ViewProps = { model, issues, staticResult, staticBusy, raw, focus, go, runStatic, inspectSite };

  if (tabId === undefined) {
    return <div class="empty-state">Open this panel from Chrome DevTools.</div>;
  }

  return (
    <div class="app">
      <header class="topbar">
        <nav class="tabs" role="tablist">
          {TABS.map((t) => (
            <button
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              class={tab === t.id ? "tab on" : "tab"}
              onClick={() => go(t.id)}
              data-testid={`tabbtn-${t.id}`}
            >
              {t.label}
              {t.id === "components" && model.components.length > 0 && <span class="pill">{model.components.length}</span>}
              {t.id === "sdk" && model.loads.length > 0 && <span class="pill">{model.loads.length}</span>}
              {t.id === "code" && staticResult && <span class="pill">{staticResult.findings.filter((f) => !f.library && (f.relevance !== "weak" || f.runtimeComponentUids?.length || f.requestCallbacks?.length)).length}</span>}
              {t.id === "issues" && issues.length > 0 && (
                <span class={`pill ${counts.error ? "error" : counts.warning ? "warning" : "info"}`} data-testid="issue-pill">
                  {issues.length}
                </span>
              )}
            </button>
          ))}
        </nav>
        <div class="tools">
          {exportNote && <span class="muted">{exportNote}</span>}
          <label class="filter" title="Show tokens, emails, names and addresses as captured. Off by default.">
            <input type="checkbox" checked={raw} onChange={() => setRaw(!raw)} data-testid="raw-toggle" />
            Show raw
          </label>
          <label class="filter" title="Also record request and response bodies of calls made inside PayPal callbacks, from now on. Card numbers and CVVs are always removed.">
            <input
              type="checkbox"
              checked={settings.captureBodies}
              onChange={() => updateSettings({ captureBodies: !settings.captureBodies })}
              data-testid="bodies-toggle"
            />
            Capture bodies
          </label>
          {canDownloadHar && (
            <button
              class="btn small"
              type="button"
              onClick={downloadHar}
              data-testid="har-download"
              title="Saves the requests DevTools has seen since it was opened as a HAR file. Passwords, cookies and tokens are removed unless Show raw is on. To record without DevTools, use the button in the extension's toolbar popup."
            >
              Download network log (HAR)
            </button>
          )}
          <details class="menu">
            <summary class="btn small" data-testid="export-menu">Export</summary>
            <div class="menu-items">
              <button
                type="button"
                onClick={downloadBundle}
                data-testid="download-bundle"
                title="One .zip with the report, the captured events and the network log DevTools has seen (no response bodies). For a complete network log, record from the extension's toolbar popup."
              >
                Download debug bundle (.zip)
              </button>
              <button type="button" onClick={() => doExport("md", "copy")} data-testid="copy-md">Copy Markdown report</button>
              <button type="button" onClick={() => doExport("md", "download")}>Download Markdown</button>
              <button type="button" onClick={() => doExport("json", "copy")} data-testid="copy-json">Copy JSON report</button>
              <button type="button" onClick={() => doExport("json", "download")}>Download JSON</button>
            </div>
          </details>
          <button class="btn small" type="button" onClick={clear} title="Discard everything captured for this page">
            Clear
          </button>
        </div>
      </header>

      {!raw || !model.detected ? null : <div class="banner">Raw values are shown. Exports made now are not redacted.</div>}

      <main class="content">
        {!model.detected && events.every((e) => e.type === "window-opened") ? (
          <div class="empty-state" data-testid="empty-state">
            <h2>Nothing captured for this tab yet</h2>
            <p>
              The inspector only runs on sites you switch it on for. Click the extension's toolbar icon, turn on <strong>Enable on this site</strong>
              , and the tab reloads with the inspector running.
            </p>
            <p class="muted">{connected ? "Connected — waiting for the page to load a PayPal SDK." : "Connecting to the extension…"}</p>
          </div>
        ) : (
          <>
            {tab === "summary" && <SummaryTab {...props} />}
            {tab === "sdk" && <SdkLoadTab {...props} />}
            {tab === "components" && <ComponentsTab {...props} />}
            {tab === "timeline" && <TimelineTab {...props} />}
            {tab === "code" && <CodeTab {...props} />}
            {tab === "issues" && <IssuesTab {...props} />}
          </>
        )}
      </main>
    </div>
  );
}

render(<App />, document.getElementById("app")!);
