import type { ErrorInfo, EventPayload, Frame, Serialized, TargetInfo } from "../shared/events";
import type { Model } from "../analysis/model";
import type { StaticFinding } from "../analysis/static";

/**
 * A detector is everything the inspector knows about one payment SDK. It has two halves that are
 * bundled separately:
 *
 *  - `DetectorHooks`  runs inside the merchant page (MAIN world) and emits events.
 *  - `Detector`       runs in the extension (service worker / panel) and interprets those events.
 *
 * To add an SDK, create `src/detectors/<name>/` with both halves and register them in
 * `hooks-registry.ts` and `registry.ts`.
 */

// ---------------------------------------------------------------------------------------------
// Page side
// ---------------------------------------------------------------------------------------------

export interface ObservedScript {
  scriptId: number;
  element: HTMLScriptElement;
  src: string;
  attrs: Record<string, string>;
}

export interface CallbackOptions {
  /** Called with the callback's arguments before the merchant's function runs. */
  onArgs?: (args: unknown[], invocationId: number) => void;
}

export interface MethodCallHandle {
  callId: number;
}

/** Services the instrumentation core offers to detector hooks. */
export interface HookContext {
  readonly detectorId: string;
  emit(event: EventPayload): void;
  nextId(): number;
  serialize(value: unknown): Serialized;
  serializeError(err: unknown): ErrorInfo;
  /** Stack of the page code that called into the SDK (extension frames removed). */
  captureStack(): Frame[];
  describeTarget(target: unknown): TargetInfo;
  /**
   * Returns a transparent stand-in for `fn` that calls `handler` instead. `this`, static properties,
   * `name`, `length` and `new` all behave like the original. Wrapping the same function twice
   * returns the same stand-in.
   */
  wrapFunction<F extends Function>(
    fn: F,
    handler: (call: (thisArg: unknown, args: unknown[]) => unknown, thisArg: unknown, args: unknown[]) => unknown,
  ): F;
  isWrapped(fn: unknown): boolean;
  /** Replaces `obj[key]` in place with a wrapped function. Returns false if the property is locked. */
  wrapMethod(
    obj: object,
    key: string,
    handler: (call: (thisArg: unknown, args: unknown[]) => unknown, thisArg: unknown, args: unknown[]) => unknown,
  ): boolean;
  /** Wraps a merchant callback so its invocations, results, errors and network calls are logged. */
  wrapCallback<F extends Function>(componentId: number, name: string, fn: F, options?: CallbackOptions): F;
  /**
   * Records a method call on a component and its outcome. `invoke` performs the real call; its
   * return value (or a derived promise with identical behaviour) must be returned to the caller.
   */
  recordMethod(
    componentId: number,
    method: string,
    args: unknown[],
    invoke: () => unknown,
    extra?: {
      target?: TargetInfo;
      onResult?: (value: unknown) => void;
      serializeArgs?: boolean;
      /** Replaces the result before it is serialized (e.g. to summarize an SDK object). */
      mapResult?: (value: unknown) => unknown;
    },
  ): unknown;
  /** Observes a promise that is handed back to the merchant, without changing how it behaves. */
  observeForCaller<T>(value: T, onOk: (v: unknown) => void, onErr: (e: unknown) => void): T;
  /** Observes a promise that the SDK will consume. */
  observeForSdk(value: unknown, onOk: (v: unknown) => void, onErr: (e: unknown) => void): void;
  /** Installs an accessor on `window[name]` that reports every value assigned to or read from it. */
  trapGlobal(name: string, onValue: (value: unknown) => void): void;
  /** Attributes requests that started within `withinMs` before now to a component call. */
  adoptRecentRequests(componentId: number, label: string, withinMs: number): void;
  isThenable(value: unknown): value is PromiseLike<unknown>;
  /** Reports a promise the merchant passed to the SDK as if it were a callback invocation. */
  trackPromise(componentId: number, name: string, promise: unknown): void;
}

export interface DetectorHooks {
  id: string;
  /** Script URLs that belong to this SDK. */
  scriptUrlPatterns: RegExp[];
  /** Scripts served by the SDK vendor: calls made from them are the SDK's own, not the merchant's. */
  vendorUrlPatterns?: RegExp[];
  install(ctx: HookContext): void;
  /** A matching `<script>` was found (before it has executed, when possible). */
  onScript?(ctx: HookContext, script: ObservedScript): void;
  /** A matching script finished executing (or failed). Runs before the page's own load handlers. */
  onScriptLoad?(ctx: HookContext, script: ObservedScript, ok: boolean): void;
  /** Called at DOMContentLoaded, load, and shortly after, to pick up anything missed. */
  rescan?(ctx: HookContext): void;
}

// ---------------------------------------------------------------------------------------------
// Analysis side
// ---------------------------------------------------------------------------------------------

export type Severity = "error" | "warning" | "info";
export type Confidence = "high" | "medium" | "low";

export interface Evidence {
  label: string;
  detail?: string;
  code?: string;
  componentUid?: string;
  loadId?: string;
  findingId?: string;
}

export interface RuleMatch {
  /** Overrides the rule's title for this match. */
  message?: string;
  severity?: Severity;
  confidence?: Confidence;
  evidence: Evidence[];
}

export interface LintContext {
  model: Model;
  pageUrl: string;
  /** Best guess at whether the page is a live merchant site rather than a dev / staging host. */
  isProductionHost: boolean;
  /** Present only once static analysis has run (panel only). */
  staticFindings?: StaticFinding[];
  /** Epoch ms used for "never resolved" checks. */
  now: number;
}

export interface Rule {
  id: string;
  severity: Severity;
  confidence: Confidence;
  title: string;
  description: string;
  docs: string;
  check(ctx: LintContext): RuleMatch[];
}

export interface Issue {
  ruleId: string;
  detector: string;
  severity: Severity;
  confidence: Confidence;
  title: string;
  description: string;
  docs: string;
  evidence: Evidence[];
}

export interface ParamRow {
  name: string;
  value: string;
  meaning: string;
  kind: "query" | "attribute";
  secret?: boolean;
  note?: string;
}

export interface StaticPattern {
  id: string;
  label: string;
  /** Cheap pre-filter on the raw source text. */
  text: RegExp;
}

export interface Detector {
  id: string;
  name: string;
  scriptUrlPatterns: RegExp[];
  /** Scripts served by the SDK vendor itself: skipped by static analysis. */
  vendorScriptPatterns: RegExp[];
  staticPatterns: StaticPattern[];
  /** Property / method names that mark SDK usage in an AST. */
  staticNames: {
    calls: string[];
    callPrefixes: string[];
    properties: string[];
    identifiers: string[];
    strings: RegExp[];
    /**
     * Match kinds (`call:Buttons`, `prop:clientId`…) whose names are common outside this SDK. On
     * their own they only count as integration code when the surrounding code matches `context`.
     */
    genericKinds: string[];
    context: RegExp;
  };
  rules: Rule[];
  /** The integration described in one paragraph. */
  summarize(model: Model): string;
  /** The same description in parts, for display. */
  describe(model: Model): Summary;
}

export interface SummaryFact {
  /** Stable name, so a view can place the row. */
  id: string;
  label: string;
  /** One or more values; several are shown one per line. */
  values: string[];
  /** Why, or what it is based on. */
  note?: string;
  /** The values are code (selectors, names). */
  code?: boolean;
}

export interface Summary {
  /** One sentence naming the SDK and how it is loaded. */
  headline: string;
  /** Labelled facts about the integration, shown as rows of the summary table. */
  facts: SummaryFact[];
  /** What to do on the page to capture what has not run yet. */
  next: string[];
}
