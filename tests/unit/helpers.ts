import type { ErrorInfo, Frame, PpiEvent, Serialized, StoredEvent, TargetInfo } from "../../src/shared/events";
import { buildModel, type Model } from "../../src/analysis/model";
import { runLint } from "../../src/analysis/lint";
import type { Issue } from "../../src/detectors/types";
import type { StaticFinding } from "../../src/analysis/static";

export const fn = (src: string, name = ""): Serialized => ({ $t: "fn", name, src });

export const visibleTarget = (selector: string, elementId = 1): TargetInfo => ({
  kind: "selector",
  selector,
  exists: true,
  connected: true,
  visible: true,
  matchCount: 1,
  elementId,
  width: 300,
  height: 0,
});

/** Builds an event log the way the page instrumentation would emit it. */
export class Log {
  events: StoredEvent[] = [];
  private seq = 0;
  private id = 0;
  private t = 1_700_000_000_000;

  constructor(public pageUrl = "https://shop.example.com/checkout") {}

  private push(event: Record<string, unknown>, advance = 5): void {
    this.t += advance;
    this.events.push({
      seq: ++this.seq,
      t: this.t,
      pt: this.t - 1_700_000_000_000,
      detector: "paypal",
      frameUrl: this.pageUrl,
      isTop: true,
      frameId: 0,
      ...event,
    } as unknown as StoredEvent);
  }

  advance(ms: number): this {
    this.t += ms;
    return this;
  }

  get now(): number {
    return this.t;
  }

  script(src: string, attrs: Record<string, string> = {}, opts: { insertedBy?: "parser" | "dynamic"; ok?: boolean } = {}): number {
    const scriptId = ++this.id;
    this.push({ type: "sdk-script", scriptId, src, attrs, insertedBy: opts.insertedBy ?? "parser", async: false, defer: false, inHead: true });
    this.push({ type: "sdk-script-loaded", scriptId, ok: opts.ok ?? true, durationMs: 40 });
    return scriptId;
  }

  global(namespace = "paypal", generation: "v5" | "v6" = "v5", keys = ["version", "Buttons"]): void {
    this.push({ type: "sdk-global", namespace, generation, version: generation === "v5" ? "5.0.500" : "6.70.0", keys });
  }

  component(
    api: string,
    config: Serialized = {},
    opts: { generation?: "v5" | "v6"; namespace?: string; parentId?: number; stack?: Frame[] } = {},
  ): number {
    const componentId = ++this.id;
    this.push({
      type: "component-create",
      componentId,
      parentId: opts.parentId,
      api,
      generation: opts.generation ?? "v5",
      namespace: opts.namespace ?? "paypal",
      config,
      stack: opts.stack ?? [{ url: "https://shop.example.com/static/app.min.js", line: 1, col: 1200 }],
    });
    return componentId;
  }

  method(
    componentId: number,
    method: string,
    opts: { target?: TargetInfo; args?: Serialized[]; outcome?: "returned" | "resolved" | "threw" | "rejected"; value?: Serialized; error?: ErrorInfo } = {},
  ): void {
    const callId = ++this.id;
    this.push({ type: "component-method", callId, componentId, method, args: opts.args ?? [], target: opts.target, stack: [] });
    this.push({
      type: "component-method-result",
      callId,
      componentId,
      method,
      outcome: opts.outcome ?? (method.endsWith("render") ? "resolved" : "returned"),
      value: opts.value,
      error: opts.error,
      durationMs: 3,
    });
  }

  render(componentId: number, target: TargetInfo, opts: { outcome?: "resolved" | "rejected"; error?: ErrorInfo } = {}): void {
    this.method(componentId, "render", { target, ...opts });
  }

  callback(
    componentId: number,
    name: string,
    opts: {
      args?: Serialized[];
      outcome?: "returned" | "resolved" | "threw" | "rejected" | null;
      value?: Serialized;
      error?: ErrorInfo;
      actions?: { path: string; args?: Serialized[] }[];
      network?: { method?: string; url: string; status?: number; error?: string; requestBody?: string; responseBody?: string; api?: "fetch" | "xhr" }[];
    } = {},
  ): number {
    const invocationId = ++this.id;
    this.push({ type: "callback-start", invocationId, componentId, name, args: opts.args ?? [] });
    for (const action of opts.actions ?? []) {
      this.push({ type: "action-call", invocationId, componentId, callback: name, path: action.path, args: action.args ?? [] });
    }
    for (const n of opts.network ?? []) {
      const requestId = ++this.id;
      const base = { type: "network", requestId, api: n.api ?? "fetch", method: n.method ?? "POST", url: n.url, invocationId, componentId, callback: name, attribution: "sync" };
      this.push({ ...base, phase: "start", requestBody: n.requestBody, stack: [] });
      this.push({ ...base, phase: "end", status: n.status ?? 200, ok: (n.status ?? 200) < 400, error: n.error, durationMs: 20, responseBody: n.responseBody }, 20);
    }
    if (opts.outcome !== null) {
      this.push({
        type: "callback-end",
        invocationId,
        componentId,
        name,
        outcome: opts.outcome ?? "resolved",
        wasAsync: true,
        value: opts.value,
        error: opts.error,
        durationMs: 25,
      });
    }
    return invocationId;
  }

  api(name: string, result?: Serialized, namespace = "paypal"): void {
    this.push({ type: "api-call", namespace, name, args: [], result, stack: [] });
  }

  dom(kind: "message-attr" | "web-component", tag: string, attrs: Record<string, string> = {}): void {
    this.push({ type: "dom-element", kind, tag, attrs, target: visibleTarget(tag) });
  }

  env(env: "sandbox" | "production", source = "iframe on www.sandbox.paypal.com"): void {
    this.push({ type: "env-evidence", env, source });
  }

  raw(event: Partial<PpiEvent> & { type: string }): void {
    this.push(event as Record<string, unknown>);
  }

  model(): Model {
    return buildModel(this.events, this.pageUrl);
  }

  lint(opts: { staticFindings?: StaticFinding[]; now?: number } = {}): Issue[] {
    return runLint(this.model(), { now: opts.now ?? this.t + 1000, staticFindings: opts.staticFindings });
  }

  issues(ruleId: string, opts: { staticFindings?: StaticFinding[]; now?: number } = {}): Issue[] {
    return this.lint(opts).filter((i) => i.ruleId === ruleId);
  }
}

export const SDK = "https://www.paypal.com/sdk/js";

/** A page with one healthy v5 Buttons integration; rule tests start from this and break one thing. */
export function healthyLog(query = "client-id=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789&currency=USD&components=buttons,messages", pageUrl?: string): { log: Log; buttons: number } {
  const log = new Log(pageUrl);
  log.script(`${SDK}?${query}`, { "data-page-type": "checkout" });
  log.global();
  const buttons = log.component("Buttons", {
    createOrder: fn('()=>fetch("/api/orders",{method:"POST"}).then(r=>r.json()).then(o=>o.id)', "createOrder"),
    onApprove: fn('d=>fetch("/api/orders/"+d.orderID+"/capture",{method:"POST"})', "onApprove"),
    onCancel: fn("()=>{}", "onCancel"),
    onError: fn("e=>console.error(e)", "onError"),
  });
  log.render(buttons, visibleTarget("#paypal-buttons"));
  const messages = log.component("Messages", { amount: 50, pageType: "checkout" });
  log.render(messages, visibleTarget("#message", 2));
  return { log, buttons };
}
