import { globalRef } from "../shared/site";
import { useMemo, useState } from "preact/hooks";
import type { Issue, Severity } from "../detectors/types";
import { describeSdkLoad, V5_DEFAULTS } from "../detectors/paypal/sdk-url";
import { getDetector } from "../detectors/registry";
import { countIssues } from "../analysis/lint";
import { renders, sdkLoader, type AttemptOutcome, type CheckoutAttempt, type ComponentModel, type Invocation, type Model, type NetworkCall, type TimelineItem, type TimeToButton } from "../analysis/model";
import type { StaticFinding } from "../analysis/static";
import { annotateCode, knownCallsFor } from "../analysis/annotate";
import { requestKey, traceInvocation, type CallbackTrace } from "../analysis/callback-trace";
import { displayClientId } from "../analysis/report";
import { getPath, isMarker, isPlainSerialized } from "../shared/serialize";
import { formatFrame } from "../shared/stack";
import type { Serialized } from "../shared/events";
import type { StaticResult } from "./static-runner";
import { Badge, CodeBlock, Section, ValueTree, ms, shortScript, useFocus } from "./ui";
import { decodeToken } from "../shared/jwt";

export type TabId = "summary" | "sdk" | "components" | "timeline" | "code" | "issues";
export type Focus = { type: "component"; uid: string } | { type: "finding"; id: string } | null;

export interface ViewProps {
  model: Model;
  issues: Issue[];
  staticResult: StaticResult | null;
  staticBusy: boolean;
  raw: boolean;
  focus: Focus;
  go: (tab: TabId, focus?: Focus) => void;
  runStatic: () => void;
  /** Starts or stops inspecting an embedded frame's site; resolves with an error message on failure. */
  inspectSite: (site: string, on: boolean) => Promise<string | undefined>;
}

const SEVERITY_LABEL: Record<Severity, string> = { error: "Error", warning: "Warning", info: "Info" };

// ---------------------------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------------------------

function fundingSummary(model: Model): { enabled: string[]; disabled: string[]; eligible?: string[]; standalone: string[] } {
  const list = (name: string) => {
    const out = new Set<string>();
    for (const l of model.loads) for (const v of (l.parsed.params[name] ?? "").split(",")) if (v.trim()) out.add(v.trim());
    return [...out];
  };
  const fundingCall = [...model.apiCalls].reverse().find((c) => c.name === "getFundingSources" && Array.isArray(c.result));
  const standalone = new Set<string>();
  for (const c of model.components) {
    const fs = getPath(c.config, ["fundingSource"]);
    if (typeof fs === "string") standalone.add(fs);
  }
  return {
    enabled: list("enable-funding"),
    disabled: list("disable-funding"),
    eligible: fundingCall ? (fundingCall.result as Serialized[]).filter((x): x is string => typeof x === "string") : undefined,
    standalone: [...standalone],
  };
}

/** The wait for the first button as one bar, split into what the page did and what the SDK did. */
function TimeToButtonView({ timing }: { timing: TimeToButton }) {
  const share = (n: number) => (timing.totalMs ? (n / timing.totalMs) * 100 : 0);
  return (
    <div class="ttb" data-testid="time-to-button">
      <div class="ttb-head">
        <strong>Time to first button</strong> <span data-testid="ttb-total">{ms(timing.totalMs)}</span>
        <span class="muted"> · on this page load, until {timing.componentLabel} finished rendering</span>
      </div>
      <div class="ttb-bar" role="img" aria-label={timing.phases.map((p) => `${p.label}: ${p.ms} ms`).join(", ")}>
        {timing.phases.map((p) => (p.ms > 0 ? <span class={`ttb-seg ttb-${p.id}`} style={{ width: `${share(p.ms)}%` }} title={`${p.label}: ${ms(p.ms)}`} /> : null))}
      </div>
      <table class="ttb-phases">
        {timing.phases.map((p) => (
          <tr data-testid={`ttb-${p.id}`}>
            <td>
              <span class={`ttb-key ttb-${p.id}`} /> {p.label}
              {p.note && <span class="muted"> · {p.note}</span>}
            </td>
            <td class="num">{ms(p.ms)}</td>
            <td class="num muted">{Math.round(share(p.ms))}%</td>
          </tr>
        ))}
      </table>
    </div>
  );
}

export function SummaryTab({ model, issues, raw, go }: ViewProps) {
  const counts = countIssues(issues);
  const detector = getDetector("paypal");
  const versions = Array.from(new Set(model.globals.map((g) => g.version).filter(Boolean)));
  const clientIds = Array.from(new Set(model.loads.map((l) => l.parsed.params["client-id"]).filter(Boolean)));
  const v6Auth = model.components.filter((c) => c.api === "createInstance").map((c) => getPath(c.config, ["clientId"])).filter((v): v is string => typeof v === "string");
  const componentCounts = new Map<string, number>();
  for (const c of model.components) componentCounts.set(c.api, (componentCounts.get(c.api) ?? 0) + 1);
  const sdkComponents = Array.from(new Set(model.loads.flatMap((l) => l.parsed.components)));
  const funding = fundingSummary(model);
  const summary = detector?.describe(model);
  /** A row of the table that the detector describes in words. */
  const fact = (id: string) => {
    const f = summary?.facts.find((x) => x.id === id);
    if (!f) return null;
    return (
      <>
        <dt>{f.label}</dt>
        <dd data-testid={`fact-${f.id}`}>
          {f.values.map((value, i) => (
            <div class={f.code ? "mono" : undefined}>
              {value}
              {f.note && i === f.values.length - 1 && <span class="muted"> · {f.note}</span>}
            </div>
          ))}
        </dd>
      </>
    );
  };

  return (
    <div class="tab-body" data-testid="tab-summary">
      {summary && (
        <div class="summary" data-testid="summary-text">
          <p class="lede">{summary.headline}</p>
          {summary.next.map((step) => (
            <p class="next-step" data-testid="summary-next">
              <strong>Next step</strong> {step}
            </p>
          ))}
        </div>
      )}

      <div class="issue-strip">
        {(["error", "warning", "info"] as Severity[]).map((s) => (
          <button class={`issue-count ${s}`} type="button" onClick={() => go("issues")} data-testid={`count-${s}`}>
            <span class="n">{counts[s]}</span>
            <span>{SEVERITY_LABEL[s]}{counts[s] === 1 ? "" : s === "info" ? "" : "s"}</span>
          </button>
        ))}
      </div>

      {model.timeToButton && <TimeToButtonView timing={model.timeToButton} />}

      <dl class="facts">
        <dt>SDK</dt>
        <dd>
          {model.generations.length ? model.generations.map((g) => (g === "v5" ? "JS SDK v5" : "Web SDK v6")).join(" + ") : "—"}
          {versions.length > 0 && <span class="muted"> · {versions.join(", ")}</span>}
        </dd>
        {fact("framework")}
        {fact("integration")}
        <dt>Loaded by</dt>
        <dd data-testid="loaded-by">
          {model.loads.length === 0 ? (
            "—"
          ) : (
            Array.from(new Map(model.loads.map((l) => sdkLoader(model, l)).map((l) => [l.name + l.confidence, l])).values()).map((loader) => (
              <div>
                {loader.library === "braintree-web" ? <Badge kind="info">Braintree</Badge> : null} {loader.confidence === "likely" ? "Probably " : ""}
                {loader.name}
                <span class="muted"> · {loader.reason}</span>
              </div>
            ))
          )}
        </dd>
        <dt>Environment</dt>
        <dd>
          <Badge kind={model.env}>{model.env}</Badge>
          {model.envReason && <span class="muted"> {model.envReason}</span>}
        </dd>
        <dt>Client ID</dt>
        <dd class="mono" data-testid="client-id">
          {[...clientIds, ...v6Auth].map((id) => displayClientId(id)).join(", ") || "—"}
        </dd>
        <dt>SDK loads</dt>
        <dd>
          <a onClick={() => go("sdk")}>{model.loads.length} script{model.loads.length === 1 ? "" : "s"}</a>
          {model.loads.some((l) => l.parsed.namespace !== "paypal") && (
            <span class="muted"> · global: {Array.from(new Set(model.loads.map((l) => globalRef(l.parsed.namespace)))).join(", ")}</span>
          )}
        </dd>
        {fact("configuration")}
        {fact("instance")}
        <dt>Components loaded</dt>
        <dd>{sdkComponents.length ? sdkComponents.join(", ") : model.generations.includes("v6") ? "chosen in createInstance()" : "—"}</dd>
        <dt>Components in use</dt>
        <dd>
          {componentCounts.size === 0
            ? "none created yet"
            : [...componentCounts].map(([api, n]) => (
                <a class="chip" onClick={() => go("components")}>
                  {api}
                  {n > 1 ? ` ×${n}` : ""}
                </a>
              ))}
        </dd>
        {fact("presentation-mode")}
        {fact("rendered-into")}
        <dt>Checkout attempts</dt>
        <dd data-testid="attempt-summary">
          {model.attempts.length === 0 ? (
            <span class="muted">none yet — click a PayPal button on the page</span>
          ) : (
            <a onClick={() => go("timeline")}>
              {model.attempts.length} ·{" "}
              {Array.from(new Set(model.attempts.map((a) => a.outcome)))
                .map((o) => `${model.attempts.filter((a) => a.outcome === o).length} ${OUTCOME[o].label.toLowerCase()}`)
                .join(", ")}
            </a>
          )}
        </dd>
        <dt>Funding</dt>
        <dd>
          {funding.enabled.length > 0 && <div>Enabled: {funding.enabled.join(", ")}</div>}
          {funding.disabled.length > 0 && <div>Disabled: {funding.disabled.join(", ")}</div>}
          {funding.standalone.length > 0 && <div>Standalone buttons: {funding.standalone.join(", ")}</div>}
          {funding.eligible && <div>Eligible for this buyer: {funding.eligible.join(", ")}</div>}
          {funding.enabled.length + funding.disabled.length + funding.standalone.length === 0 && !funding.eligible && (
            <span class="muted">SDK defaults (nothing enabled or disabled explicitly)</span>
          )}
        </dd>
        {fact("order-creation")}
        {fact("after-approval")}
        {fact("messaging")}
      </dl>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// SDK load
// ---------------------------------------------------------------------------------------------

export function SdkLoadTab({ model, raw }: ViewProps) {
  if (model.loads.length === 0) {
    return (
      <div class="tab-body">
        <p class="empty">No PayPal SDK script has been seen on this page.</p>
      </div>
    );
  }
  return (
    <div class="tab-body" data-testid="tab-sdk">
      {model.loads.map((load, i) => {
        const rows = describeSdkLoad(load.src, load.attrs);
        const defaults =
          load.parsed.generation === "v5" ? Object.entries(V5_DEFAULTS).filter(([name]) => !(name in load.parsed.params)) : [];
        return (
          <Section
            testId="sdk-load"
            title={
              <>
                Load {i + 1} <Badge kind="gen">{load.parsed.generation}</Badge> <Badge kind={load.parsed.env}>{load.parsed.env}</Badge>
                {(() => {
                  const loader = sdkLoader(model, load);
                  return loader.library === "page" ? null : (
                    <Badge kind="neutral">
                      {loader.confidence === "likely" ? "probably " : ""}
                      {loader.library}
                    </Badge>
                  );
                })()}
                {load.loaded === false && <Badge kind="error">failed</Badge>}
              </>
            }
          >
            <div class="kv">
              <span class="muted">URL</span>
              <span class="mono wrap">{load.src}</span>
              <span class="muted">Inserted</span>
              <span>
                {load.insertedBy === "dynamic" ? "by script" : load.insertedBy === "parser" ? "in the HTML" : "before the inspector started"}
                {load.inHead ? ", in <head>" : ", in <body>"}
                {load.async ? ", async" : ""}
                {load.defer ? ", defer" : ""}
                {load.loadMs !== undefined && ` · loaded in ${ms(load.loadMs)}`}
              </span>
              {load.stack?.length ? (
                <>
                  <span class="muted">Added by</span>
                  <span class="mono wrap" data-testid="added-by">
                    {load.stack.slice(0, 3).map((frame, n) => (
                      <div>
                        {n > 0 && <span class="muted">← </span>}
                        {formatFrame(frame)}
                      </div>
                    ))}
                  </span>
                </>
              ) : null}
              <span class="muted">Global</span>
              <span class="mono">{globalRef(load.parsed.namespace)}</span>
              {!load.isTop && (
                <>
                  <span class="muted">Frame</span>
                  <span class="mono wrap">{load.frameUrl}</span>
                </>
              )}
            </div>
            <table class="grid" data-testid="param-table">
              <thead>
                <tr>
                  <th>Parameter</th>
                  <th>Value</th>
                  <th>What it means</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr data-param={row.name}>
                    <td class="mono">
                      {row.name}
                      {row.kind === "attribute" && <span class="muted"> attr</span>}
                    </td>
                    <td class="mono wrap">{decodeToken(row.value) ? <ValueTree value={row.value} openDepth={0} /> : row.value || <span class="muted">(empty)</span>}</td>
                    <td>
                      {row.meaning}
                      {row.note && <div class="note-warn">{row.note}</div>}
                    </td>
                  </tr>
                ))}
                {defaults.map(([name, value]) => (
                  <tr class="default-row">
                    <td class="mono">{name}</td>
                    <td class="mono">{value} <span class="muted">(default)</span></td>
                    <td class="muted">Not set in the URL, so the SDK default applies.</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------------------------

function NetworkTable({ calls }: { calls: NetworkCall[] }) {
  if (calls.length === 0) return null;
  return (
    <table class="grid compact" data-testid="network-table">
      <thead>
        <tr>
          <th>Request</th>
          <th>Status</th>
          <th>Time</th>
          <th>Attribution</th>
        </tr>
      </thead>
      <tbody>
        {calls.map((n) => (
          <>
            <tr>
              <td class="mono wrap">
                {n.method} {n.url}
              </td>
              <td class={n.error || (n.status ?? 0) >= 400 ? "bad" : ""}>{n.error ? "failed" : (n.status ?? "pending")}</td>
              <td>{ms(n.durationMs)}</td>
              <td class="muted">{n.attribution === "sync" ? "called directly in the callback" : n.attribution === "pending" ? "while the callback was pending" : "just before the call"}</td>
            </tr>
            {(n.requestBody || n.responseBody) && (
              <tr>
                <td colSpan={4}>
                  {n.requestBody && <CodeBlock code={"// request body\n" + n.requestBody} lang="text" />}
                  {n.responseBody && <CodeBlock code={"// response body\n" + n.responseBody} lang="text" />}
                </td>
              </tr>
            )}
          </>
        ))}
      </tbody>
    </table>
  );
}

function InvocationRow({ inv }: { inv: Invocation }) {
  const failed = inv.outcome === "threw" || inv.outcome === "rejected";
  return (
    <details class="invocation" data-testid="invocation">
      <summary>
        <Badge kind={failed ? "error" : inv.outcome ? "ok" : "pending"}>{inv.outcome ?? "running"}</Badge>
        <span class="muted">{ms(inv.durationMs)}</span>
        {typeof inv.value === "string" && <span class="mono">→ {JSON.stringify(inv.value)}</span>}
        {inv.error && <span class="bad">{inv.error.name}: {inv.error.message}</span>}
        {inv.actionCalls.map((a) => (
          <Badge kind="warning">actions.{a.path}()</Badge>
        ))}
        {inv.network.length > 0 && <span class="muted">{inv.network.length} request{inv.network.length === 1 ? "" : "s"}</span>}
      </summary>
      <div class="invocation-body">
        {inv.args.length > 0 && (
          <>
            <h5>Arguments</h5>
            {inv.args.map((a, i) => (
              <ValueTree value={a} name={i === 0 ? "data" : i === 1 ? "actions" : `arg${i}`} openDepth={i === 0 ? 2 : 0} />
            ))}
          </>
        )}
        {inv.value !== undefined && !(isMarker(inv.value, "undefined")) && (
          <>
            <h5>Returned</h5>
            <ValueTree value={inv.value} openDepth={2} />
          </>
        )}
        {inv.actionCalls.map((a) => (
          <>
            <h5>actions.{a.path}() called with</h5>
            {a.args.map((arg) => (
              <ValueTree value={arg} openDepth={3} />
            ))}
          </>
        ))}
        {inv.network.length > 0 && (
          <>
            <h5>Requests</h5>
            <NetworkTable calls={inv.network} />
          </>
        )}
      </div>
    </details>
  );
}

function configWithoutCallbacks(config: Serialized): Serialized {
  if (!isPlainSerialized(config)) return config;
  const out: { [k: string]: Serialized } = {};
  for (const [k, v] of Object.entries(config)) if (!isMarker(v, "fn") && k !== "style") out[k] = v;
  return out;
}

function ComponentCard({ component, props }: { component: ComponentModel; props: ViewProps }) {
  const { staticResult, focus, go, model } = props;
  const focused = focus?.type === "component" && focus.uid === component.uid;
  const ref = useFocus(focused);
  const link = staticResult?.links[component.uid];
  const finding = link?.findingId ? staticResult?.findings.find((f) => f.id === link.findingId) : undefined;
  const renderCalls = renders(component);
  const otherMethods = component.methods.filter((m) => !renderCalls.includes(m));
  const style = getPath(component.config, ["style"]);
  const config = configWithoutCallbacks(component.config);
  const parent = component.parentUid ? model.components.find((c) => c.uid === component.parentUid) : undefined;
  const extraInvocations = component.invocations.filter((i) => !component.callbacks.some((cb) => cb.name === i.name));
  const merchantFindingsFor = (name: string) =>
    (staticResult?.findings ?? []).filter((f) => !f.library && f.kinds.includes(`prop:${name.split(".").pop()}`)).slice(0, 3);
  const configIsEmpty = isPlainSerialized(config) && Object.keys(config).length === 0;

  return (
    <div class={`card${focused ? " focused" : ""}`} ref={ref} data-testid="component-card" data-api={component.api}>
      <div class="card-head">
        <h3>{component.label}</h3>
        <Badge kind="gen">{component.generation}</Badge>
        <span class="mono muted">
          {component.namespace}.{component.api}()
        </span>
        {parent && <span class="muted">from {parent.label}</span>}
        <span class="spacer" />
        <span class="muted">
          {renderCalls.length} render{renderCalls.length === 1 ? "" : "s"} · {component.invocations.length} callback call{component.invocations.length === 1 ? "" : "s"}
        </span>
      </div>

      {component.createError && <div class="alert error">Threw: {component.createError.message}</div>}

      <div class="kv">
        <span class="muted">Call site</span>
        <span>
          {component.callSite ? <span class="mono wrap" data-testid="call-site">{formatFrame(component.callSite)}</span> : <span class="muted">unknown</span>}
          {link?.original && (
            <div class="mono wrap original" data-testid="original-call-site">
              ↳ {link.original.source}:{link.original.line}:{link.original.column}
              {link.original.name ? ` (${link.original.name})` : ""}
            </div>
          )}
          {finding && (
            <div>
              <a onClick={() => go("code", { type: "finding", id: finding.id })} data-testid="to-code">
                Show where this lives in the bundle →
              </a>
            </div>
          )}
        </span>
        {renderCalls.map((r) => (
          <>
            <span class="muted">{r.method}</span>
            <span data-testid="render-target">
              <span class="mono">{r.target?.selector || "(no target)"}</span>{" "}
              {r.target &&
                (!r.target.exists ? (
                  <Badge kind="error">not found</Badge>
                ) : r.target.visible === false ? (
                  <Badge kind="warning">hidden: {r.target.hiddenReason}</Badge>
                ) : (
                  <Badge kind="ok">found, visible</Badge>
                ))}
              {r.target?.matchCount !== undefined && r.target.matchCount > 1 && <span class="muted"> {r.target.matchCount} elements match</span>}
              {(r.outcome === "rejected" || r.outcome === "threw") && <span class="bad"> failed: {r.error?.message}</span>}
              {r.durationMs !== undefined && r.outcome === "resolved" && <span class="muted"> · rendered in {ms(r.durationMs)}</span>}
            </span>
          </>
        ))}
      </div>

      {link?.original?.snippet && (
        <Section title="Original source at the call site" open={false}>
          <CodeBlock code={link.original.snippet.lines.join("\n")} startLine={link.original.snippet.startLine} highlightLine={link.original.line} />
        </Section>
      )}

      <Section title="Config" open testId="config">
        {configIsEmpty ? <p class="hint">No options besides the callbacks{style !== undefined ? " and style" : ""} below.</p> : <ValueTree value={config} openDepth={2} />}
      </Section>
      {style !== undefined && (
        <Section title="Style" open={false}>
          <ValueTree value={style} openDepth={3} />
        </Section>
      )}

      {component.callbacks.map((cb) => {
        const invocations = component.invocations.filter((i) => i.name === cb.name);
        return (
          <Section
            testId="callback"
            title={<span class="mono" data-testid="callback-name">{cb.name}</span>}
            count={invocations.length}
            open={component.callbacks.length <= 4}
            right={cb.looksLikeProxy ? <Badge kind="neutral">forwarding wrapper</Badge> : undefined}
          >
            {cb.looksLikeProxy && (
              <p class="hint" data-testid="proxy-hint">
                The SDK was given a small forwarding function (react-paypal-js does this), so the merchant's own code is not what is shown here.{" "}
                {merchantFindingsFor(cb.name).length > 0 ? "It most likely lives here: " : `Look for ${cb.name} in the Code tab.`}
                {merchantFindingsFor(cb.name).map((f) => (
                  <a class="chip" onClick={() => go("code", { type: "finding", id: f.id })} data-testid="proxy-source-link">
                    {f.original ? `${shortScript(f.original.source)}:${f.original.line}` : `${shortScript(f.scriptUrl)}:${f.start.line}:${f.start.col}`} →
                  </a>
                ))}
              </p>
            )}
            <CodeBlock code={cb.source} pretty testId="callback-source" annotate={(text) => annotateCode(text, [component], { rootCallback: cb.name })} />
            {cb.truncated && <p class="hint">Source truncated.</p>}
            {invocations.length === 0 ? <p class="hint">Not called yet.</p> : invocations.map((inv) => <InvocationRow inv={inv} />)}
          </Section>
        );
      })}

      {extraInvocations.length > 0 && (
        <Section title="Promises passed to the SDK" count={extraInvocations.length}>
          {extraInvocations.map((inv) => (
            <div>
              <div class="mono">{inv.name}</div>
              <InvocationRow inv={inv} />
            </div>
          ))}
        </Section>
      )}

      {component.network.length > 0 && (
        <Section title="Related requests" count={component.network.length}>
          <NetworkTable calls={component.network} />
        </Section>
      )}

      {otherMethods.length > 0 && (
        <Section title="Other calls" count={otherMethods.length} open={false}>
          <table class="grid compact">
            <tbody>
              {otherMethods.map((m) => (
                <tr>
                  <td class="mono">{m.method}()</td>
                  <td>
                    {m.args.length > 0 && m.args.map((a) => <ValueTree value={a} openDepth={0} />)}
                  </td>
                  <td>
                    {m.outcome === "rejected" || m.outcome === "threw" ? (
                      <span class="bad">{m.error?.message}</span>
                    ) : m.value !== undefined ? (
                      <ValueTree value={m.value} name="→" openDepth={0} />
                    ) : (
                      <span class="muted">{m.outcome ?? "pending"}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}

      <Section title="Stack at creation" open={false}>
        <ol class="stack">
          {component.stack.map((f, i) => (
            <li class="mono wrap">
              {formatFrame(f)}
              {link?.frames[i] && (
                <div class="original">
                  ↳ {link.frames[i]!.source}:{link.frames[i]!.line}:{link.frames[i]!.column}
                </div>
              )}
            </li>
          ))}
        </ol>
      </Section>
    </div>
  );
}

/**
 * Says when checkout may live somewhere the extension is not looking: an embedded frame from
 * another site, or a PayPal button that was on the page without being seen created.
 */
export function FrameNotice({ props }: { props: ViewProps }) {
  const { model, inspectSite } = props;
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const hasButtons = model.components.some((c) => c.api === "Buttons");
  const frames = model.embeddedFrames;
  const open = frames.filter((f) => !f.inspected);
  const watched = frames.filter((f) => f.inspected);
  if (frames.length === 0 && model.uncapturedButtons === 0) return null;
  const act = async (site: string, on: boolean) => {
    setBusy(site);
    setError("");
    const failed = await inspectSite(site, on);
    setBusy("");
    if (failed) setError(failed);
  };
  const row = (f: (typeof frames)[number]) => (
    <div class="frame-row" data-testid="frame-site">
      <span class="mono">{f.site}</span>
      {f.related && <Badge kind="info">same company domain</Badge>}
      {f.inspected ? (
        <button class="btn" disabled={busy !== ""} onClick={() => act(f.site, false)} data-testid="frame-stop">
          Stop inspecting
        </button>
      ) : (
        <button class="btn primary" disabled={busy !== ""} onClick={() => act(f.site, true)} data-testid="frame-inspect">
          {busy === f.site ? "Enabling…" : "Inspect this frame too"}
        </button>
      )}
    </div>
  );
  return (
    <div class={"alert " + (!hasButtons && open.length > 0 ? "warning" : "info")} data-testid="frame-notice">
      {model.uncapturedButtons > 0 && (
        <p data-testid="uncaptured-buttons">
          A PayPal button is on the page, but the extension did not see it being created, so its callbacks were not recorded. Reload the page with DevTools open; if it still is not captured, the button was
          created in a way the inspector does not hook yet.
        </p>
      )}
      {open.length > 0 && (
        <>
          <p>
            {hasButtons
              ? "This page also embeds frames from other sites that are not being inspected."
              : "No PayPal button was captured, and this page embeds frames from other sites that are not being inspected. If the PayPal button is inside one of them, its createOrder and other callbacks run in that frame."}{" "}
            Inspecting a frame asks Chrome for access to that one site and reloads the page.
          </p>
          {open.map(row)}
        </>
      )}
      {watched.length > 0 && (
        <>
          <p class="muted">Embedded frames being inspected:</p>
          {watched.map(row)}
        </>
      )}
      {error && <p class="bad">{error}</p>}
    </div>
  );
}

export function ComponentsTab(props: ViewProps) {
  const { model } = props;
  const elements = model.domElements;
  if (model.components.length === 0 && elements.length === 0) {
    return (
      <div class="tab-body">
        <FrameNotice props={props} />
        <p class="empty">No PayPal component has been created on this page yet.</p>
      </div>
    );
  }
  return (
    <div class="tab-body" data-testid="tab-components">
      <FrameNotice props={props} />
      {model.components.map((c) => (
        <ComponentCard key={c.uid} component={c} props={props} />
      ))}
      {elements.length > 0 && (
        <Section title="PayPal elements in the page" count={elements.length}>
          <table class="grid compact">
            <thead>
              <tr>
                <th>Element</th>
                <th>Attributes</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {elements.map((d) => (
                <tr>
                  <td class="mono">{d.kind === "message-attr" ? d.target.selector : `<${d.tag}>`}</td>
                  <td class="mono wrap">
                    {Object.entries(d.attrs)
                      .map(([k, v]) => (v ? `${k}="${v}"` : k))
                      .join(" ")}
                  </td>
                  <td>{d.target.visible === false ? <Badge kind="warning">hidden: {d.target.hiddenReason}</Badge> : <Badge kind="ok">visible</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------------------------

const KIND_LABEL: Record<TimelineItem["kind"], string> = {
  page: "Page",
  checkout: "Checkout",
  "paypal-page": "PayPal",
  "sdk-download": "SDK",
  "sdk-script": "SDK",
  "sdk-loaded": "SDK",
  "sdk-global": "SDK",
  create: "Create",
  method: "Call",
  callback: "Callback",
  action: "Action",
  network: "Network",
  api: "API",
  dom: "DOM",
  note: "Note",
};

/** What a callback did when it ran: the API calls made inside it, what came back, what it returned. */
function CallbackTraceView({ trace, props, open }: { trace: CallbackTrace; props: ViewProps; open?: boolean }) {
  const { staticResult, go } = props;
  const inv = trace.invocation;
  const threw = inv.outcome === "threw" || inv.outcome === "rejected";
  const problems = trace.checks.filter((c) => c.level !== "info").length;
  return (
    <Section
      testId="callback-trace"
      open={open}
      title={<>Inside <span class="mono">{trace.name}</span></>}
      count={trace.requests.length}
      right={problems > 0 ? <Badge kind="error">{problems} problem{problems === 1 ? "" : "s"}</Badge> : undefined}
    >
      {trace.checks.length > 0 && (
        <div class="code-issues" data-testid="trace-checks">
          {trace.checks.map((c) => (
            <div class="code-issue">
              <Badge kind={c.level}>{SEVERITY_LABEL[c.level]}</Badge> <span>{c.message}</span>
            </div>
          ))}
        </div>
      )}
      <div class="kv">
        <span class="muted">{threw ? "Failed with" : "Returned to the SDK"}</span>
        <span data-testid="trace-returned">
          {threw ? (
            <span class="bad">{inv.error?.name}: {inv.error?.message}</span>
          ) : inv.outcome === undefined ? (
            <span class="muted">still running</span>
          ) : (
            <ValueTree value={inv.value ?? { $t: "undefined" }} openDepth={1} />
          )}
          {inv.durationMs !== undefined && <span class="muted"> after {ms(inv.durationMs)}</span>}
        </span>
      </div>
      {inv.actionCalls.map((a) => (
        <div>
          <Badge kind="warning">actions.{a.path}()</Badge> <span class="muted">called in the browser with</span>
          {a.args.map((arg) => (
            <ValueTree value={arg} openDepth={2} />
          ))}
        </div>
      ))}
      {trace.requests.length === 0 ? (
        <p class="hint">No API request was seen while {trace.name} ran.</p>
      ) : (
        <table class="grid compact" data-testid="trace-requests">
          <thead>
            <tr>
              <th class="num">+ms</th>
              <th>API call</th>
              <th>Status</th>
              <th class="num">Took</th>
              <th>Made by</th>
            </tr>
          </thead>
          <tbody>
            {trace.requests.map((r) => {
              const code = staticResult?.requestCode[requestKey(trace.frameId, r.call.requestId)];
              const findings = (code?.findingIds ?? []).map((id) => staticResult!.findings.find((f) => f.id === id)).filter(Boolean) as StaticFinding[];
              const original = code?.frames.find(Boolean);
              // With a source map, the functions' real names replace the minified ones.
              const realNames = findings.map((f) => /(?:function\s+|^\s*(?:async\s+)?)([A-Za-z_$][\w$]*)\s*\(/.exec(f.original?.snippet?.lines[0] ?? "")?.[1]);
              const chain = findings.length > 0 && realNames.every(Boolean) ? (realNames as string[]).reverse() : r.chain;
              return (
                <>
                  <tr class={r.failed ? "error" : ""} data-testid="trace-request">
                    <td class="num mono">{r.offsetMs}</td>
                    <td class="mono wrap">
                      {r.call.method} {r.host && <span class="muted">{r.host}</span>}
                      {r.path}
                    </td>
                    <td class={r.failed ? "bad" : ""}>{r.call.error ? "failed" : (r.call.status ?? "pending")}</td>
                    <td class="num mono">{ms(r.call.durationMs)}</td>
                    <td data-testid="trace-chain">
                      <span class="mono">{chain.length ? chain.join(" → ") : <span class="muted">unknown</span>}</span>
                      {original && (
                        <div class="mono wrap original">
                          ↳ {original.source}:{original.line}
                        </div>
                      )}
                      {r.call.attribution !== "sync" && <div class="muted">started while {trace.name} was waiting (likely, not certain)</div>}
                    </td>
                  </tr>
                  {(r.apiError || r.call.requestBody || r.call.responseBody || findings.length > 0) && (
                    <tr>
                      <td />
                      <td colSpan={4}>
                        {r.apiError && (
                          <div class="alert error" data-testid="api-error">
                            PayPal API error: <span class="mono">{[r.apiError.name, ...r.apiError.issues].filter(Boolean).join(" · ")}</span>
                            {r.apiError.message && <div>{r.apiError.message}</div>}
                            {r.apiError.debugId && (
                              <div>
                                debug_id <span class="mono">{r.apiError.debugId}</span>
                              </div>
                            )}
                          </div>
                        )}
                        {findings.length > 0 && (
                          <div>
                            <span class="muted">Code that made this call: </span>
                            {findings.map((f) => (
                              <a class="chip" onClick={() => go("code", { type: "finding", id: f.id })} data-testid="trace-code-link">
                                {f.original ? `${shortScript(f.original.source)}:${f.original.line}` : `${shortScript(f.scriptUrl)}:${f.start.line}:${f.start.col}`} →
                              </a>
                            ))}
                          </div>
                        )}
                        {r.call.requestBody && <CodeBlock code={"// request body\n" + r.call.requestBody} lang="text" />}
                        {r.call.responseBody && <CodeBlock code={"// response body\n" + r.call.responseBody} lang="text" />}
                      </td>
                    </tr>
                  )}
                </>
              );
            })}
          </tbody>
        </table>
      )}
      {trace.requests.length > 0 && !trace.bodiesCaptured && (
        <p class="hint">Turn on "Capture bodies" (top right) and repeat the checkout to see what was sent and returned, including PayPal's error name and debug_id.</p>
      )}
    </Section>
  );
}

const OUTCOME: Record<AttemptOutcome, { label: string; kind: string }> = {
  approved: { label: "Approved", kind: "ok" },
  "approved-then-error": { label: "Approved, then error", kind: "error" },
  error: { label: "Error", kind: "error" },
  cancelled: { label: "Cancelled by buyer", kind: "warning" },
  "create-failed": { label: "Order creation failed", kind: "error" },
  "stopped-by-page": { label: "Stopped by the page (onClick)", kind: "warning" },
  abandoned: { label: "Window closed, no callback", kind: "warning" },
  "in-progress": { label: "In progress", kind: "pending" },
};

interface AttemptStep {
  t: number;
  label: string;
  detail?: string;
  took?: number;
  bad?: boolean;
}

function attemptSteps(a: CheckoutAttempt): AttemptStep[] {
  const steps: AttemptStep[] = [];
  const callback = (inv: typeof a.click, extra?: string) => {
    if (!inv) return;
    const bad = inv.outcome === "threw" || inv.outcome === "rejected";
    steps.push({
      t: inv.t,
      label: inv.name,
      detail: bad ? `${inv.outcome}: ${inv.error?.message ?? ""}` : (extra ?? (inv.outcome === undefined ? "still running" : undefined)),
      took: inv.durationMs,
      bad,
    });
    for (const n of inv.network) {
      let path = n.url;
      try {
        path = new URL(n.url).pathname;
      } catch {
        /* keep as is */
      }
      steps.push({ t: n.t, label: `  ${n.method} ${path}`, detail: n.status !== undefined ? `→ ${n.status}` : (n.error ?? "no response yet"), took: n.durationMs, bad: n.ok === false || !!n.error });
    }
  };
  callback(a.click, a.click?.actionCalls.some((c) => c.path === "reject") ? "the page called actions.reject()" : undefined);
  callback(a.create, typeof a.create?.value === "string" ? `→ ${a.create.value}` : undefined);
  if (a.window) {
    steps.push({ t: a.window.openT, label: "PayPal window opened", detail: a.window.context === "iframe" ? "in-page overlay (popup was not used)" : a.window.context });
    if (a.window.closeT !== undefined) steps.push({ t: a.window.closeT, label: "PayPal window closed", detail: `open for ${ms(Math.round(a.window.closeT - a.window.openT))}` });
  }
  for (const p of a.pages) {
    if (p.phase === "navigated") steps.push({ t: p.t, label: `  PayPal page ${p.path}`, detail: [p.errorCode && `error code ${p.errorCode}`, p.host].filter(Boolean).join(" · "), bad: !!p.errorCode });
    else if (p.phase === "closed" && a.window?.closeT === undefined) steps.push({ t: p.t, label: "PayPal window closed" });
  }
  for (const inv of a.shipping) callback(inv);
  for (const inv of a.terminals) callback(inv, inv.name.endsWith("onError") ? (isPlainSerialized(inv.args[0]) || isMarker(inv.args[0], "error") ? String((inv.args[0] as any).message ?? "") : undefined) : undefined);
  return steps.sort((x, y) => x.t - y.t);
}

/** Each run through checkout, from click to outcome, with how far the buyer got. */
function CheckoutAttempts({ props }: { props: ViewProps }) {
  const { model, go } = props;
  if (model.attempts.length === 0) {
    if (!model.detected) return null;
    return (
      <div data-testid="no-attempts">
        <h2 class="group-title">Checkout attempts</h2>
        <p class="hint">
          None yet. An attempt appears when a PayPal button that the extension captured is clicked{model.components.some((c) => c.api === "Buttons") ? "." : " — and no Buttons component has been captured on this page (see the Components tab)."}
        </p>
        <FrameNotice props={props} />
      </div>
    );
  }
  return (
    <div data-testid="attempts">
      <h2 class="group-title">Checkout attempts</h2>
      <p class="hint">One per click on a PayPal button: what the page did, when PayPal's window opened and closed, and how it ended.</p>
      {model.attempts.map((a) => {
        const steps = attemptSteps(a);
        const outcome = OUTCOME[a.outcome];
        return (
          <div class="card" data-testid="attempt" data-outcome={a.outcome}>
            <div class="card-head">
              <h3>Attempt {a.id}</h3>
              <Badge kind={outcome.kind}>{outcome.label}</Badge>
              <a onClick={() => go("components", { type: "component", uid: a.componentUid })}>{a.componentLabel}</a>
              <span class="spacer" />
              <span class="muted">
                started +{ms(Math.max(0, Math.round(a.startT - model.startT)))}
                {a.endT !== undefined && ` · lasted ${ms(Math.max(0, Math.round(a.endT - a.startT)))}`}
              </span>
            </div>
            {a.furthest && <p data-testid="attempt-furthest">{a.furthest}</p>}
            <div class="kv">
              <span class="muted">Order ID</span>
              <span class="mono" data-testid="attempt-order">{a.orderId ?? <span class="muted">none returned</span>}</span>
            </div>
            <table class="grid compact">
              <tbody>
                {steps.map((s) => (
                  <tr class={s.bad ? "error" : ""}>
                    <td class="num mono">+{ms(Math.max(0, Math.round(s.t - a.startT)))}</td>
                    <td class="mono" style={{ whiteSpace: "pre" }}>{s.label}</td>
                    <td class={s.bad ? "bad" : "muted"}>{s.detail}</td>
                    <td class="num mono">{ms(s.took)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {(() => {
              const component = model.components.find((c) => c.uid === a.componentUid);
              if (!component) return null;
              const approve = a.terminals.find((t) => t.name.endsWith("onApprove"));
              return (
                <>
                  {a.create && <CallbackTraceView trace={traceInvocation(component, a.create, model.pageUrl)} props={props} open />}
                  {approve && <CallbackTraceView trace={traceInvocation(component, approve, model.pageUrl)} props={props} open={false} />}
                </>
              );
            })()}
            {a.window && a.pages.length === 0 && (
              <p class="hint" data-testid="follow-hint">
                To see which PayPal page the buyer reached, turn on "Follow the PayPal window" in the extension's toolbar popup, then try again.
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** How long after the page started loading each step of an SDK script's load happened. */
function LoadTiming({ model }: { model: Model }) {
  const loads = model.loads.filter((l) => l.isTop);
  if (!model.pageStartKnown || loads.length === 0) return null;
  const at = (t: number | undefined) => (t === undefined ? <span class="muted">—</span> : `+${ms(Math.max(0, Math.round(t - model.startT)))}`);
  return (
    <div class="load-timing" data-testid="load-timing">
      <h2 class="group-title">From page load to the SDK</h2>
      <p class="hint">Time since the page started loading (navigation start).</p>
      <table class="grid compact">
        <thead>
          <tr>
            <th>SDK script</th>
            <th class="num">Script tag reached</th>
            <th class="num">Download started</th>
            <th class="num">Downloaded</th>
            <th class="num">Finished running</th>
          </tr>
        </thead>
        <tbody>
          {loads.map((load) => (
            <tr data-testid="load-timing-row">
              <td>
                <span class="mono">{load.src.replace(/^https?:\/\//, "").split(/[?#]/)[0]}</span>{" "}
                <span class="muted">
                  {load.parsed.generation} · {load.insertedBy === "dynamic" ? "inserted by script" : "in the HTML"}
                  {load.async ? " · async" : load.defer ? " · defer" : ""}
                </span>
              </td>
              <td class="num mono" data-testid="tag-reached">{at(load.t)}</td>
              <td class="num mono">{at(load.fetchStartT)}</td>
              <td class="num mono">
                {at(load.responseEndT)}
                {load.fetchStartT !== undefined && load.responseEndT !== undefined && <span class="muted"> ({ms(Math.round(load.responseEndT - load.fetchStartT))})</span>}
              </td>
              <td class="num mono">{load.loaded === false ? <span class="bad">failed</span> : at(load.loadedT)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function TimelineTab(props: ViewProps) {
  const { model, go } = props;
  const groups = useMemo(() => Array.from(new Set(model.timeline.map((t) => KIND_LABEL[t.kind]))), [model.timeline]);
  const [hidden, setHidden] = useState<string[]>([]);
  const items = model.timeline.filter((t) => !hidden.includes(KIND_LABEL[t.kind]));
  if (model.timeline.length === 0) {
    return (
      <div class="tab-body">
        <p class="empty">Nothing has happened yet.</p>
      </div>
    );
  }
  return (
    <div class="tab-body" data-testid="tab-timeline">
      <LoadTiming model={model} />
      <CheckoutAttempts props={props} />
      <h2 class="group-title">All events</h2>
      <div class="filters">
        {groups.map((g) => (
          <label class="filter">
            <input
              type="checkbox"
              checked={!hidden.includes(g)}
              onChange={() => setHidden(hidden.includes(g) ? hidden.filter((h) => h !== g) : [...hidden, g])}
            />
            {g}
          </label>
        ))}
      </div>
      <table class="grid timeline">
        <thead>
          <tr>
            <th class="num" title={model.pageStartKnown ? "Milliseconds since the page started loading" : "Milliseconds since the first captured event"}>+ms</th>
            <th>Type</th>
            <th>Event</th>
            <th class="num">Took</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr class={item.level ?? ""} data-kind={item.kind}>
              <td class="num mono">{item.offsetMs}</td>
              <td>
                <Badge kind={`kind-${item.kind}`}>{KIND_LABEL[item.kind]}</Badge>
              </td>
              <td>
                {item.componentUid ? (
                  <a onClick={() => go("components", { type: "component", uid: item.componentUid! })}>{item.title}</a>
                ) : (
                  item.title
                )}
                {item.detail && <div class="muted mono wrap">{item.detail}</div>}
              </td>
              <td class="num mono">{ms(item.durationMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Code
// ---------------------------------------------------------------------------------------------

/** Issues whose evidence points at this code or at a component created from it. */
function issuesFor(issues: Issue[], findingId: string | undefined, componentUids: string[]): Issue[] {
  return issues.filter((issue) =>
    issue.evidence.some((e) => (findingId && e.findingId === findingId) || (e.componentUid !== undefined && componentUids.includes(e.componentUid))),
  );
}

function CodeIssues({ issues, go }: { issues: Issue[]; go: ViewProps["go"] }) {
  if (issues.length === 0) return null;
  return (
    <div class="code-issues" data-testid="code-issues">
      {issues.map((issue) => (
        <div class="code-issue">
          <Badge kind={issue.severity}>{SEVERITY_LABEL[issue.severity]}</Badge> <span>{issue.title}</span>{" "}
          <a onClick={() => go("issues")}>details →</a>
        </div>
      ))}
    </div>
  );
}

/** The callback functions exactly as the SDK received them, for the components created by a piece of code. */
function CallbackSources({ components, open }: { components: ComponentModel[]; open?: boolean }) {
  const withCallbacks = components.filter((c) => c.callbacks.length > 0);
  if (withCallbacks.length === 0) return null;
  return (
    <>
      {withCallbacks.map((c) => (
        <Section title={`Callback functions ${c.label} received`} count={c.callbacks.length} open={open !== false} testId="code-callbacks">
          <p class="hint">Each function exactly as the SDK received it, wherever in the bundle it is defined.</p>
          {c.callbacks.map((cb) => {
            const calls = c.invocations.filter((i) => i.name === cb.name).length;
            return (
            <div class="cb-source" data-testid="code-callback">
              <div class="cb-source-head">
                <span class="mono cb-name">{cb.name}</span>
                <span class="muted">{calls === 0 ? "not called yet" : `called ${calls}×`}</span>
                {cb.looksLikeProxy && <Badge kind="neutral">forwarding wrapper</Badge>}
              </div>
              <CodeBlock code={cb.source} pretty annotate={(text) => annotateCode(text, [c], { rootCallback: cb.name })} />
            </div>
            );
          })}
        </Section>
      ))}
    </>
  );
}

/** A component whose call site could not be located in a readable script: show what was captured at runtime. */
function UnlocatedComponentCard({ component, props }: { component: ComponentModel; props: ViewProps }) {
  const { go, issues } = props;
  return (
    <div class="card" data-testid="unlocated-card">
      <div class="card-head">
        <h3>{component.label}</h3>
        <span class="mono muted wrap">{component.callSite ? formatFrame(component.callSite) : "call site unknown"}</span>
        <span class="spacer" />
        <a class="chip" onClick={() => go("components", { type: "component", uid: component.uid })}>
          runtime details →
        </a>
      </div>
      <CodeIssues issues={issuesFor(issues, undefined, [component.uid])} go={go} />
      <p class="hint">The script containing this call could not be read, so only the callbacks the SDK received are shown.</p>
      <CallbackSources components={[component]} open />
    </div>
  );
}

/** A pattern that finds a static match (`prop:createOrder`, `call:Buttons`…) in displayed code. */
function chipPattern(kind: string, label: string): string | undefined {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = (s: string) => `(?<![\\w$])${esc(s)}(?![\\w$])`;
  const [type, name = ""] = [kind.slice(0, kind.indexOf(":")), kind.slice(kind.indexOf(":") + 1)];
  switch (type) {
    case "call":
      return name.split(".").map(word).join("\\s*\\.\\s*") + "\\s*\\(";
    case "client-order":
      return name.split(".").map(word).join("\\s*\\.\\s*");
    case "prop":
    case "ref":
      return word(name);
    case "string": {
      const inner = label.replace(/^["`]|["`]$/g, "").slice(0, 30);
      return inner ? esc(inner) : undefined;
    }
    default:
      return undefined;
  }
}

function FindingCard({ finding, props }: { finding: StaticFinding; props: ViewProps }) {
  const { focus, go, model, issues } = props;
  const focused = focus?.type === "finding" && focus.id === finding.id;
  const ref = useFocus(focused);
  const hasOriginal = !!finding.original?.snippet;
  const [view, setView] = useState<"original" | "bundle">(hasOriginal ? "original" : "bundle");
  const chips = Array.from(new Map(finding.matches.map((m) => [m.label, m])).values());
  const [reveal, setReveal] = useState<{ pattern: string; n: number } | null>(null);
  const components = (finding.runtimeComponentUids ?? []).map((uid) => model.components.find((c) => c.uid === uid)).filter(Boolean) as ComponentModel[];
  // Code that was not seen running can still be matched to a component by the callbacks it defines.
  const annotateWith = components.length > 0 ? components : finding.library ? [] : model.components;
  const annotate = useMemo(() => (annotateWith.length ? (text: string) => annotateCode(text, annotateWith) : undefined), [model, finding.id]);
  // The bundle view is the analysed code re-formatted, so calls can also be matched by position.
  const annotateBundle = useMemo(() => {
    if (!annotateWith.length) return undefined;
    const knownCalls = components.length ? knownCallsFor(finding, components) : [];
    return (text: string) => annotateCode(text, annotateWith, { knownCalls });
  }, [model, finding.id]);
  return (
    <div class={`card${focused ? " focused" : ""}`} ref={ref} data-testid="finding-card">
      <div class="card-head">
        <h3 class="mono">
          {shortScript(finding.scriptUrl)}:{finding.start.line}:{finding.start.col}
        </h3>
        {finding.library && <Badge kind="neutral">inside {finding.library}</Badge>}
        {finding.parseMode === "loose" && <Badge kind="neutral">parsed tolerantly</Badge>}
        {finding.parseMode === "text" && <Badge kind="warning">could not parse — text match</Badge>}
        <span class="spacer" />
        {components.map((c) => (
          <a class="chip" onClick={() => go("components", { type: "component", uid: c.uid })} data-testid="to-component">
            ran as {c.label} →
          </a>
        ))}
        {(finding.requestCallbacks ?? []).map((name) => (
          <span class="chip" data-testid="request-chip">makes a request during {name}</span>
        ))}
      </div>
      <CodeIssues issues={issuesFor(issues, finding.id, finding.runtimeComponentUids ?? [])} go={go} />
      <div class="chips">
        {chips.slice(0, 14).map((m) => {
          const pattern = chipPattern(m.kind, m.label);
          if (!pattern) return <span class="chip static">{m.label}</span>;
          return (
            <button
              type="button"
              class={`chip static clickable${reveal?.pattern === pattern ? " on" : ""}`}
              title="Show this in the code below (click again for the next one)"
              data-testid="match-chip"
              onClick={() => setReveal({ pattern, n: reveal?.pattern === pattern ? reveal.n + 1 : 0 })}
            >
              {m.label}
            </button>
          );
        })}
      </div>
      <div class="kv">
        <span class="muted">Bundle</span>
        <span class="mono wrap">{finding.scriptUrl}</span>
        {finding.original && (
          <>
            <span class="muted">Original</span>
            <span class="mono wrap" data-testid="finding-original">
              {finding.original.source}:{finding.original.line}
            </span>
          </>
        )}
      </div>
      {hasOriginal && (
        <div class="seg">
          <button type="button" class={view === "original" ? "on" : ""} onClick={() => setView("original")}>
            Original source
          </button>
          <button type="button" class={view === "bundle" ? "on" : ""} onClick={() => setView("bundle")}>
            Bundle (pretty-printed)
          </button>
        </div>
      )}
      {view === "original" && finding.original?.snippet ? (
        <CodeBlock code={finding.original.snippet.lines.join("\n")} startLine={finding.original.snippet.startLine} testId="finding-code" annotate={annotate} explainEmpty={components.length > 0} reveal={reveal} />
      ) : (
        <CodeBlock code={finding.pretty ?? finding.code} pretty={!finding.pretty} testId="finding-code" annotate={annotateBundle} explainEmpty={components.length > 0} reveal={reveal} />
      )}
      <CallbackSources components={components} />
    </div>
  );
}

export function CodeTab(props: ViewProps) {
  const { staticResult, staticBusy, runStatic } = props;
  const [showLibrary, setShowLibrary] = useState(false);
  const [showWeak, setShowWeak] = useState(false);
  if (!staticResult) {
    return (
      <div class="tab-body" data-testid="tab-code">
        <p class="empty">{staticBusy ? "Reading and analysing the page's scripts…" : "Static analysis has not run yet."}</p>
        {!staticBusy && (
          <button class="btn" type="button" onClick={runStatic}>
            Analyse scripts
          </button>
        )}
      </div>
    );
  }
  const { model } = props;
  const all = staticResult.findings;
  const ranAt = (f: StaticFinding) => (f.runtimeComponentUids?.length ?? 0) > 0 || (f.requestCallbacks?.length ?? 0) > 0;
  // The page's own code that was seen calling the SDK: certain, so it leads.
  const ran = all.filter((f) => ranAt(f) && !f.library).sort((a, b) => (b.runtimeComponentUids?.length ? 1 : 0) - (a.runtimeComponentUids?.length ? 1 : 0));
  const other = all.filter((f) => !ranAt(f) && !f.library && f.relevance !== "weak");
  const library = all.filter((f) => f.library);
  const weak = all.filter((f) => !ranAt(f) && !f.library && f.relevance === "weak");
  const unlocated = model.components.filter((c) => !c.parentUid && !staticResult.links[c.uid]?.findingId);
  const analysed = staticResult.scripts.filter((s) => s.status === "analyzed");
  const shown = ran.length + other.length;
  return (
    <div class="tab-body" data-testid="tab-code" data-ready="true">
      <div class="toolbar-row">
        <span class="muted">
          {shown} piece{shown === 1 ? "" : "s"} of integration code · {staticResult.scripts.length} scripts examined
          {staticResult.source === "fetch" && " · sources fetched directly (open inside DevTools for full coverage)"}
        </span>
        <span class="spacer" />
        <button class="btn small" type="button" onClick={runStatic} disabled={staticBusy}>
          {staticBusy ? "Analysing…" : "Re-run"}
        </button>
      </div>
      {staticResult.error && <div class="alert warning">{staticResult.error}</div>}

      {(ran.length > 0 || unlocated.length > 0) && (
        <>
          <h2 class="group-title" data-testid="group-ran">Where this page calls the SDK</h2>
          <p class="hint">Seen at runtime: the code below created the components on this page. Any issues found are listed on each block.</p>
          {ran.map((f) => (
            <FindingCard key={f.id} finding={f} props={props} />
          ))}
          {unlocated.map((c) => (
            <UnlocatedComponentCard key={c.uid} component={c} props={props} />
          ))}
        </>
      )}

      {other.length > 0 && (
        <>
          <h2 class="group-title" data-testid="group-other">{ran.length > 0 || unlocated.length > 0 ? "Other PayPal code in the page's scripts" : "PayPal code in the page's scripts"}</h2>
          <p class="hint">Found by reading the scripts. This code has not been seen running on this page{model.components.length > 0 ? "" : " yet"}.</p>
          {other.map((f) => (
            <FindingCard key={f.id} finding={f} props={props} />
          ))}
        </>
      )}

      {shown === 0 && unlocated.length === 0 && <p class="empty">No PayPal-related code was found in the page's own scripts.</p>}

      {library.length > 0 && (
        <div class="library-toggle">
          <label class="filter">
            <input type="checkbox" checked={showLibrary} onChange={() => setShowLibrary(!showLibrary)} />
            Show {library.length} finding{library.length === 1 ? "" : "s"} inside libraries (paypal-js, react-paypal-js, Braintree)
          </label>
        </div>
      )}
      {showLibrary && library.map((f) => <FindingCard key={f.id} finding={f} props={props} />)}

      {weak.length > 0 && (
        <div class="library-toggle">
          <label class="filter" data-testid="weak-toggle">
            <input type="checkbox" checked={showWeak} onChange={() => setShowWeak(!showWeak)} />
            Show {weak.length} low-confidence match{weak.length === 1 ? "" : "es"} (generic names such as clientId, with no mention of PayPal nearby)
          </label>
        </div>
      )}
      {showWeak && weak.map((f) => <FindingCard key={f.id} finding={f} props={props} />)}

      <Section title="Scripts examined" count={staticResult.scripts.length} open={false}>
        <table class="grid compact" data-testid="scripts-table">
          <thead>
            <tr>
              <th>Script</th>
              <th class="num">Size</th>
              <th>Result</th>
              <th>Source map</th>
            </tr>
          </thead>
          <tbody>
            {staticResult.scripts.map((s) => (
              <tr>
                <td class="mono wrap">{s.url}</td>
                <td class="num">{s.bytes ? `${Math.round(s.bytes / 1024)} kB` : ""}</td>
                <td>
                  {s.status === "analyzed"
                    ? `${s.findings} finding${s.findings === 1 ? "" : "s"}`
                    : s.status === "skipped-vendor"
                      ? "PayPal's own script — skipped"
                      : s.status === "not-relevant"
                        ? "nothing PayPal-related"
                        : s.status === "too-large"
                          ? "too large"
                          : "could not be read"}
                </td>
                <td>
                  {s.map === "mapped" ? "loaded" : s.map === "no-comment" ? "none" : s.map === "unreachable" ? "referenced but not reachable" : s.map === "invalid" ? "invalid" : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------------------------

export function IssuesTab({ issues, go, model }: ViewProps) {
  if (!model.detected) {
    return (
      <div class="tab-body">
        <p class="empty">No PayPal SDK detected, so there is nothing to check.</p>
      </div>
    );
  }
  if (issues.length === 0) {
    return (
      <div class="tab-body" data-testid="tab-issues">
        <p class="empty">No issues found by the checks that could run.</p>
      </div>
    );
  }
  return (
    <div class="tab-body" data-testid="tab-issues">
      {issues.map((issue) => (
        <div class={`card issue ${issue.severity}`} data-testid="issue" data-rule={issue.ruleId} data-severity={issue.severity}>
          <div class="card-head">
            <Badge kind={issue.severity}>{SEVERITY_LABEL[issue.severity]}</Badge>
            <h3>{issue.title}</h3>
            <span class="spacer" />
            <span class="muted">confidence: {issue.confidence}</span>
          </div>
          <p class="desc">{issue.description}</p>
          <ul class="evidence">
            {issue.evidence.map((ev) => (
              <li>
                <strong>{ev.label}</strong>
                {ev.detail && <span class="mono wrap"> — {ev.detail}</span>}
                {ev.componentUid && (
                  <a class="jump" onClick={() => go("components", { type: "component", uid: ev.componentUid! })}>
                    component →
                  </a>
                )}
                {ev.findingId && (
                  <a class="jump" onClick={() => go("code", { type: "finding", id: ev.findingId! })}>
                    code →
                  </a>
                )}
                {ev.loadId && (
                  <a class="jump" onClick={() => go("sdk")}>
                    SDK load →
                  </a>
                )}
                {ev.code && <CodeBlock code={ev.code} pretty />}
              </li>
            ))}
          </ul>
          <div class="issue-foot">
            <a href={issue.docs} target="_blank" rel="noreferrer">
              PayPal docs ↗
            </a>
            <span class="muted mono">{issue.ruleId}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
