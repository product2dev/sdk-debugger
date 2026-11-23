import type { Frame, Serialized } from "../shared/events";
import { isMarker } from "../shared/serialize";
import type { ComponentModel, Invocation, Model, NetworkCall } from "./model";

/**
 * What a callback such as createOrder actually did when it ran: the API calls made inside it (and
 * inside the functions it calls), what came back, what the callback returned to the SDK, and the
 * problems that can be read off those facts.
 */

export interface TraceCheck {
  level: "error" | "warning" | "info";
  message: string;
}

/** The error object PayPal's REST API returns, when a captured response body carries one. */
export interface ApiErrorInfo {
  name?: string;
  message?: string;
  debugId?: string;
  issues: string[];
}

export interface TracedRequest {
  call: NetworkCall;
  /** Milliseconds after the callback started. */
  offsetMs: number;
  host: string;
  path: string;
  /** Page functions on the way to the request, outermost first (`createOrderOnServer`, `postJson`). */
  chain: string[];
  /** The page's own frames of the request's stack, innermost first. */
  frames: Frame[];
  failed: boolean;
  apiError?: ApiErrorInfo;
  /** The request went straight from the browser to PayPal's REST API. */
  directToPayPalApi: boolean;
}

export interface CallbackTrace {
  componentUid: string;
  componentLabel: string;
  frameId: number;
  name: string;
  invocation: Invocation;
  requests: TracedRequest[];
  /** The value handed back to the SDK, when the callback has finished. */
  returned?: Serialized;
  checks: TraceCheck[];
  bodiesCaptured: boolean;
}

const CREATE_NAMES = /^(createOrder|createSubscription|createBillingAgreement|createVaultSetupToken)$/;
const VENDOR_FRAME = /^https?:\/\/(?:[\w-]+\.)*(paypal\.com|paypalobjects\.com)\//i;
const PAYPAL_API_HOST = /^api(-m)?(\.sandbox)?\.paypal\.com$/i;

function findApiError(body: string | undefined): ApiErrorInfo | undefined {
  if (!body) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    const m = /"debug_id"\s*:\s*"([\w-]+)"/.exec(body);
    return m ? { debugId: m[1], issues: [] } : undefined;
  }
  // Merchants often wrap PayPal's error (`{ error: {...} }`, `{ details: {...} }`): look a few levels down.
  const visit = (value: unknown, depth: number): ApiErrorInfo | undefined => {
    if (!value || typeof value !== "object" || depth > 3) return undefined;
    const obj = value as Record<string, unknown>;
    if (typeof obj.debug_id === "string") {
      const details = Array.isArray(obj.details) ? obj.details : [];
      return {
        name: typeof obj.name === "string" ? obj.name : undefined,
        message: typeof obj.message === "string" ? obj.message : undefined,
        debugId: obj.debug_id,
        issues: details.map((d) => (d && typeof d === "object" && typeof (d as any).issue === "string" ? ((d as any).issue as string) : "")).filter(Boolean),
      };
    }
    for (const child of Array.isArray(value) ? value.slice(0, 5) : Object.values(obj)) {
      const found = visit(child, depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  return visit(parsed, 0);
}

function traceRequest(call: NetworkCall, startT: number, pageOrigin: string): TracedRequest {
  let host = "";
  let path = call.url;
  try {
    const url = new URL(call.url, pageOrigin || undefined);
    host = url.origin === pageOrigin ? "" : url.host;
    path = url.pathname;
  } catch {
    /* keep the raw URL */
  }
  const frames = (call.stack ?? []).filter((f) => !VENDOR_FRAME.test(f.url));
  const chain = frames
    .map((f) => f.fn)
    .filter((fn): fn is string => !!fn)
    .slice(0, 5)
    .reverse();
  const failed = !!call.error || (call.status !== undefined && call.status >= 400) || call.ok === false;
  return {
    call,
    offsetMs: Math.max(0, Math.round(call.t - startT)),
    host,
    path,
    chain,
    frames,
    failed,
    apiError: findApiError(call.responseBody),
    directToPayPalApi: PAYPAL_API_HOST.test(host),
  };
}

export function traceInvocation(component: ComponentModel, inv: Invocation, pageUrl = ""): CallbackTrace {
  let pageOrigin = "";
  try {
    pageOrigin = new URL(component.frameUrl || pageUrl).origin;
  } catch {
    /* unknown */
  }
  const name = inv.name.split(".").pop()!;
  const requests = inv.network
    .slice()
    .sort((a, b) => a.t - b.t)
    .map((call) => traceRequest(call, inv.t, pageOrigin));
  const checks: TraceCheck[] = [];
  const add = (level: TraceCheck["level"], message: string) => checks.push({ level, message });
  const isCreate = CREATE_NAMES.test(name);
  const finished = inv.outcome !== undefined;
  const threw = inv.outcome === "threw" || inv.outcome === "rejected";
  const usedActions = inv.actionCalls.length > 0;
  const bodiesCaptured = inv.network.some((n) => n.requestBody !== undefined || n.responseBody !== undefined);

  if (threw) add("error", `${name} ${inv.outcome === "threw" ? "threw" : "rejected"}: ${inv.error?.message || inv.error?.name || "an error"}. The SDK reports this through onError and checkout stops.`);
  if (!finished) add("info", `${name} has not finished yet.`);

  if (isCreate && finished && !threw) {
    const value = inv.value;
    if (typeof value !== "string" || value === "") {
      const what = value === undefined || isMarker(value, "undefined") ? "nothing (undefined)" : value === null ? "null" : value === "" ? "an empty string" : typeof value === "object" ? "an object" : `a ${typeof value}`;
      add("error", `${name} returned ${what}. It must return (or resolve with) the ID as a string; a missing return, or returning the whole response object, is the usual cause.`);
    }
  }

  const failedRequests = requests.filter((r) => r.failed);
  for (const r of failedRequests) {
    const status = r.call.error ? `failed (${r.call.error})` : `returned ${r.call.status}`;
    const where = `${r.call.method} ${r.host}${r.path}`;
    if (threw) add("error", `${where} ${status}.`);
    else add("warning", `${where} ${status}, but ${name} did not throw. If the response is not checked, a failed request ends up as a bad or missing ID.`);
  }
  for (const r of requests) {
    if (r.apiError) {
      const e = r.apiError;
      add("error", `PayPal API error in the response to ${r.call.method} ${r.path}: ${[e.name, e.issues.join(", "), e.message].filter(Boolean).join(" — ")}${e.debugId ? ` (debug_id ${e.debugId})` : ""}.`);
    }
    if (r.directToPayPalApi) add("warning", `${r.call.method} ${r.host}${r.path} calls PayPal's REST API straight from the browser, which needs an access token on the page. Orders should be created by the merchant's server.`);
    if (!r.call.finished) add("info", `${r.call.method} ${r.host}${r.path} had not completed when this was recorded.`);
  }

  if (isCreate && finished && requests.length === 0 && !usedActions) {
    add("info", `No request was seen during ${name}. The ID may have been fetched earlier, or the request was made in a way the inspector cannot attribute (a web worker, a form post, sendBeacon).`);
  }
  if (isCreate && typeof inv.value === "string" && inv.value && bodiesCaptured) {
    const bodies = requests.map((r) => r.call.responseBody ?? "");
    if (bodies.some(Boolean) && !bodies.some((b) => b.includes(inv.value as string))) {
      add("info", `The returned ID "${inv.value}" does not appear in any captured response, so it did not come straight from these requests.`);
    }
  }
  const sequential = requests.filter((r) => r.call.durationMs !== undefined);
  if (requests.length > 1 && sequential.length === requests.length) {
    add("info", `${requests.length} requests were made; the buyer waits for all of them before PayPal's window can continue.`);
  }
  if (finished && (inv.durationMs ?? 0) >= 3000) add("warning", `${name} took ${Math.round(inv.durationMs!)} ms. PayPal's window shows a spinner for that long.`);

  return {
    componentUid: component.uid,
    componentLabel: component.label,
    frameId: component.frameId,
    name,
    invocation: inv,
    requests,
    returned: finished && !threw ? inv.value : undefined,
    checks,
    bodiesCaptured,
  };
}

/** A trace for every run of createOrder (and the other create* callbacks) on the page. */
export function createTraces(model: Model): CallbackTrace[] {
  const out: CallbackTrace[] = [];
  for (const component of model.components) {
    for (const inv of component.invocations) {
      if (CREATE_NAMES.test(inv.name.split(".").pop()!)) out.push(traceInvocation(component, inv, model.pageUrl));
    }
  }
  return out.sort((a, b) => a.invocation.t - b.invocation.t);
}

export const requestKey = (frameId: number, requestId: number) => `${frameId}:${requestId}`;
