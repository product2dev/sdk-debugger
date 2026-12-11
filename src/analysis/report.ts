import { globalRef } from "../shared/site";
import type { Issue } from "../detectors/types";
import { describeSdkLoad } from "../detectors/paypal/sdk-url";
import { getDetector } from "../detectors/registry";
import type { Serialized } from "../shared/events";
import { isMarker } from "../shared/serialize";
import { formatFrame } from "../shared/stack";
import { countIssues } from "./lint";
import { renders, sdkLoader, type Model } from "./model";
import { traceInvocation } from "./callback-trace";
import type { StaticFinding } from "./static";
import type { OriginalLocation } from "./sourcemap";

export interface ReportInput {
  model: Model;
  issues: Issue[];
  findings: StaticFinding[];
  /** Original (source-mapped) call sites by component uid. */
  callSites?: Record<string, OriginalLocation | undefined>;
  /** Pretty-printed callback sources by `<uid>:<callback name>`. */
  prettySources?: Record<string, string>;
  redacted: boolean;
  generatedAt: string;
}

/** Converts a serialized value to plain JSON for reports (functions become a short placeholder). */
export function toPlain(value: Serialized | undefined, keepFunctionSource = false): unknown {
  if (value === undefined || value === null || typeof value !== "object") return value ?? null;
  if (Array.isArray(value)) return value.map((v) => toPlain(v, keepFunctionSource));
  if (isMarker(value)) {
    switch (value.$t) {
      case "fn":
        return keepFunctionSource ? { function: value.name || "(anonymous)", source: value.src } : `[function ${value.name || "anonymous"}]`;
      case "undefined":
        return undefined;
      case "el":
        return `[element ${value.desc}]`;
      case "promise":
        return "[promise]";
      case "cycle":
        return "[circular]";
      case "error":
        return `[${value.name}: ${value.message}]`;
      case "removed":
        return `[removed: ${value.why}]`;
      case "date":
      case "regexp":
      case "bigint":
        return value.v;
      case "sdk-object":
        return `[SDK object: ${Array.isArray(value.methods) ? value.methods.join(", ") : ""}]`;
      default:
        return `[${value.$t}${value.desc ? " " + value.desc : ""}]`;
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as { [key: string]: Serialized })) out[k] = toPlain(v, keepFunctionSource);
  return out;
}

function code(text: string, lang = ""): string {
  const fence = text.includes("```") ? "````" : "```";
  return `${fence}${lang}\n${text}\n${fence}`;
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

/** Client IDs are public identifiers and are always shown in full. */
export function displayClientId(clientId: string | undefined): string {
  return clientId || "—";
}

export function buildMarkdownReport(input: ReportInput): string {
  const { model, issues, findings, redacted } = input;
  const counts = countIssues(issues);
  const detector = getDetector("paypal");
  const lines: string[] = [];
  const add = (...l: string[]) => lines.push(...l);

  add(`# PayPal integration report`, "");
  add(`- **Page:** ${model.pageUrl}`);
  add(`- **Captured:** ${input.generatedAt}`);
  add(`- **Environment:** ${model.env}${model.envReason ? ` (${model.envReason})` : ""}`);
  add(`- **Issues:** ${counts.error} error, ${counts.warning} warning, ${counts.info} info`);
  add(`- **Redaction:** ${redacted ? "on — tokens and personal data are masked" : "OFF — this report contains raw values"}`, "");

  add(`## Summary`, "");
  if (detector) {
    const summary = detector.describe(model);
    add(summary.headline, "");
    if (summary.facts.length) add(...summary.facts.map((f) => `- **${f.label}:** ${f.values.join(", ")}${f.note ? ` (${f.note})` : ""}`), "");
    if (summary.next.length) add(...summary.next.map((step) => `**Next step:** ${step}`), "");
  }

  if (model.timeToButton) {
    const timing = model.timeToButton;
    add(`### Time to first button: ${timing.totalMs} ms`, "");
    add(`Measured on this page load, to ${timing.componentLabel}'s render() resolving.`, "");
    add("| Phase | Time | Share |", "|---|---|---|");
    for (const phase of timing.phases) {
      const share = timing.totalMs ? Math.round((phase.ms / timing.totalMs) * 100) : 0;
      add(`| ${cell(phase.label)}${phase.note ? ` _(${cell(phase.note)})_` : ""} | ${phase.ms} ms | ${share}% |`);
    }
    add("");
  }

  add(`## Issues`, "");
  if (issues.length === 0) add("No issues found.", "");
  for (const issue of issues) {
    add(`### ${issue.severity.toUpperCase()}: ${issue.title}`, "");
    add(`${issue.description}`, "");
    add(`Rule \`${issue.ruleId}\` · confidence ${issue.confidence} · [PayPal docs](${issue.docs})`, "");
    for (const ev of issue.evidence) {
      add(`- **${ev.label}**${ev.detail ? ` — ${ev.detail}` : ""}`);
      if (ev.code) add("", code(ev.code, "js"), "");
    }
    add("");
  }

  add(`## SDK loads`, "");
  if (model.loads.length === 0) add("No SDK script was seen.", "");
  model.loads.forEach((load, i) => {
    add(`### Load ${i + 1}: ${load.parsed.generation} — ${load.parsed.env}`, "");
    add(`- **URL:** \`${load.src}\``);
    add(`- **How:** ${load.insertedBy === "dynamic" ? "inserted by script" : "in the HTML"}${load.parsed.wrapper ? ` (via ${load.parsed.wrapper})` : ""}${load.async ? ", async" : ""}${load.defer ? ", defer" : ""}`);
    {
      const loader = sdkLoader(model, load);
      add(`- **Loaded by:** ${loader.confidence === "likely" ? "probably " : ""}${loader.name} (${loader.reason})`);
    }
    add(`- **Global:** ${globalRef(load.parsed.namespace)}`);
    if (load.loaded !== undefined) add(`- **Loaded:** ${load.loaded ? `yes, in ${load.loadMs} ms` : "FAILED"}`);
    if (load.stack?.length) add(`- **Added by:** \`${formatFrame(load.stack[0])}\``);
    const rows = describeSdkLoad(load.src, load.attrs);
    if (rows.length) {
      add("", "| Parameter | Value | Meaning |", "|---|---|---|");
      for (const row of rows) {
        const value = row.value;
        add(`| \`${cell(row.name)}\` | \`${cell(value || " ")}\` | ${cell(row.meaning)}${row.note ? ` _${cell(row.note)}_` : ""} |`);
      }
    }
    add("");
  });

  add(`## Components`, "");
  if (model.components.length === 0) add("No component was created.", "");
  for (const c of model.components) {
    add(`### ${c.label} (${c.namespace}.${c.api}, ${c.generation})`, "");
    if (c.callSite) add(`- **Call site:** \`${formatFrame(c.callSite)}\``);
    const original = input.callSites?.[c.uid];
    if (original) add(`- **Original source:** \`${original.source}:${original.line}:${original.column}\``);
    for (const r of renders(c)) {
      const t = r.target;
      add(
        `- **${r.method}:** ${t ? `\`${t.selector}\` — ${!t.exists ? "NOT FOUND" : t.visible === false ? `hidden (${t.hiddenReason})` : "found, visible"}` : "(no target)"}${r.outcome === "rejected" || r.outcome === "threw" ? ` — failed: ${r.error?.message}` : ""}`,
      );
    }
    if (c.createError) add(`- **Error:** ${c.createError.message}`);
    add("", "Config:", "", code(JSON.stringify(toPlain(c.config), null, 2) ?? "undefined", "json"), "");
    for (const cb of c.callbacks) {
      const invocations = c.invocations.filter((i) => i.name === cb.name);
      add(`#### ${cb.name}${cb.looksLikeProxy ? " (forwarding wrapper — see static code)" : ""} — called ${invocations.length} time(s)`, "");
      add(code(input.prettySources?.[`${c.uid}:${cb.name}`] ?? cb.source, "js"), "");
      for (const inv of invocations) {
        add(`- ${inv.outcome ?? "still running"}${inv.durationMs !== undefined ? ` in ${inv.durationMs} ms` : ""}${inv.error ? ` — ${inv.error.name}: ${inv.error.message}` : ""}${typeof inv.value === "string" ? ` → \`${inv.value}\`` : ""}`);
        for (const a of inv.actionCalls) add(`  - called \`actions.${a.path}()\``);
        for (const n of inv.network) {
          add(`  - \`${n.method} ${n.url}\` → ${n.error ? `failed (${n.error})` : (n.status ?? "pending")}${n.durationMs !== undefined ? ` in ${n.durationMs} ms` : ""}${n.attribution === "sync" ? "" : " _(attributed by timing)_"}`);
        }
      }
      if (invocations.length) add("");
    }
    const extra = c.invocations.filter((i) => !c.callbacks.some((cb) => cb.name === i.name));
    for (const inv of extra) {
      add(`- **${inv.name}:** ${inv.outcome ?? "still pending"}${inv.error ? ` — ${inv.error.message}` : ""}`);
      for (const n of inv.network) add(`  - \`${n.method} ${n.url}\` → ${n.error ? "failed" : (n.status ?? "pending")}`);
    }
    for (const n of c.network) add(`- \`${n.method} ${n.url}\` → ${n.status ?? "pending"} _(${n.callback})_`);
    add("");
  }

  if (model.attempts.length) {
    add(`## Checkout attempts`, "");
    for (const a of model.attempts) {
      add(`### Attempt ${a.id} — ${a.outcome.replace(/-/g, " ")} (${a.componentLabel})`, "");
      if (a.furthest) add(a.furthest, "");
      add(`- **Order ID:** ${a.orderId ? `\`${a.orderId}\`` : "none returned"}`);
      const component = model.components.find((c) => c.uid === a.componentUid);
      if (a.create && component) {
        const trace = traceInvocation(component, a.create, model.pageUrl);
        for (const r of trace.requests) {
          add(`- **API call inside ${trace.name}:** \`${r.call.method} ${r.host}${r.path}\` → ${r.call.error ? "failed" : (r.call.status ?? "pending")}${r.call.durationMs !== undefined ? ` in ${r.call.durationMs} ms` : ""}${r.chain.length ? ` (made by ${r.chain.join(" → ")})` : ""}`);
        }
        for (const c of trace.checks) add(`- **${c.level}:** ${c.message}`);
      }
      if (a.create) add(`- **${a.create.name}:** ${a.create.outcome ?? "still running"}${a.create.durationMs !== undefined ? ` in ${a.create.durationMs} ms` : ""}${a.create.error ? ` — ${a.create.error.message}` : ""}`);
      if (a.window) add(`- **PayPal window:** opened${a.window.context ? ` as ${a.window.context}` : ""}${a.window.closeT !== undefined ? `, closed after ${Math.round(a.window.closeT - a.window.openT)} ms` : ", still open"}`);
      const pages = a.pages.filter((p) => p.phase === "navigated");
      if (pages.length) add(`- **PayPal pages:** ${pages.map((p) => `\`${p.path}\`${p.errorCode ? ` (error code ${p.errorCode})` : ""}`).join(" → ")}`);
      if (a.shipping.length) add(`- **Shipping callbacks:** ${a.shipping.length}`);
      for (const t of a.terminals) add(`- **${t.name}:** ${t.outcome ?? "still running"}${t.error ? ` — ${t.error.message}` : ""}`);
      add("");
    }
  }

  add(`## Timeline`, "", "| +ms | Event | Detail | Duration |", "|---:|---|---|---:|");
  for (const item of model.timeline.slice(0, 400)) {
    add(`| ${item.offsetMs} | ${cell(item.title)} | ${cell(item.detail ?? "")} | ${item.durationMs !== undefined ? item.durationMs + " ms" : ""} |`);
  }
  if (model.timeline.length > 400) add("", `_…${model.timeline.length - 400} more events in the JSON report._`);
  add("");

  const merchantFindings = findings.filter((f) => !f.library);
  if (findings.length) {
    add(`## Static code findings`, "");
    for (const f of merchantFindings.slice(0, 25)) {
      add(`### ${f.scriptUrl}:${f.start.line}:${f.start.col}`, "");
      add(`Matches: ${f.matches.map((m) => m.label).filter((v, i, a) => a.indexOf(v) === i).join(", ")}`);
      if (f.original) add(`Original source: \`${f.original.source}:${f.original.line}\``);
      add("", code(f.original?.snippet ? f.original.snippet.lines.join("\n") : (f.pretty ?? f.code), "js"), "");
    }
    const libraryCount = findings.length - merchantFindings.length;
    if (libraryCount) add(`_${libraryCount} further finding(s) are inside wrapper libraries (paypal-js / react-paypal-js) and are omitted here._`, "");
  }

  add("---", "_Generated by PayPal Integration Inspector. Captured in the browser; nothing was sent anywhere._", "");
  return lines.join("\n");
}

export function buildJsonReport(input: ReportInput): unknown {
  const { model, issues, findings } = input;
  const detector = getDetector("paypal");
  return {
    tool: "PayPal Integration Inspector",
    generatedAt: input.generatedAt,
    redacted: input.redacted,
    page: model.pageUrl,
    environment: { value: model.env, reason: model.envReason },
    summary: detector?.summarize(model),
    issueCounts: countIssues(issues),
    issues,
    sdkLoads: model.loads.map((l) => ({
      src: l.src,
      attributes: l.attrs,
      generation: l.parsed.generation,
      environment: l.parsed.env,
      namespace: l.parsed.namespace,
      wrapper: l.parsed.wrapper,
      loadedBy: sdkLoader(model, l),
      insertedBy: l.insertedBy,
      insertedByStack: l.stack,
      afterRouteChange: l.softNavigation,
      afterInteraction: l.afterInteraction,
      loaded: l.loaded,
      loadMs: l.loadMs,
      params: describeSdkLoad(l.src, l.attrs),
    })),
    globals: model.globals,
    components: model.components.map((c) => ({
      id: c.uid,
      label: c.label,
      api: c.api,
      generation: c.generation,
      namespace: c.namespace,
      parent: c.parentUid,
      callSite: c.callSite,
      originalCallSite: input.callSites?.[c.uid],
      stack: c.stack,
      config: toPlain(c.config),
      callbacks: c.callbacks.map((cb) => ({
        name: cb.name,
        forwardingWrapper: cb.looksLikeProxy,
        source: cb.source,
        prettySource: input.prettySources?.[`${c.uid}:${cb.name}`],
      })),
      methods: c.methods.map((m) => ({ ...m, args: m.args.map((a) => toPlain(a)), value: toPlain(m.value) })),
      invocations: c.invocations.map((i) => ({
        ...i,
        args: i.args.map((a) => toPlain(a)),
        value: toPlain(i.value),
        actionCalls: i.actionCalls.map((a) => ({ ...a, args: a.args.map((x) => toPlain(x)) })),
      })),
      network: c.network,
      error: c.createError,
    })),
    apiCalls: model.apiCalls.map((a) => ({ ...a, args: a.args.map((x) => toPlain(x)), result: toPlain(a.result) })),
    domElements: model.domElements,
    pageTimings: model.page,
    timeToButton: model.timeToButton,
    checkoutAttempts: model.attempts,
    timeline: model.timeline,
    staticFindings: findings.map((f) => ({ ...f, code: f.code.length > 20000 ? f.code.slice(0, 20000) : f.code })),
  };
}
