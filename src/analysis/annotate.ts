import type { Serialized } from "../shared/events";
import { isMarker, isPlainSerialized } from "../shared/serialize";
import { renders, type ComponentModel, type Invocation } from "./model";
import { findingContainsFrame, parseProgram, type StaticFinding } from "./static";
import type { Frame } from "../shared/events";

/**
 * Connects a piece of displayed code to what was recorded at runtime: marks where each SDK callback
 * is defined, and attaches the recorded values to the names that carried them — config options,
 * callback parameters, render targets. Only values that crossed the SDK boundary are known; other
 * local variables are not.
 */

export interface Annotation {
  /** Character offsets into the annotated text. */
  start: number;
  end: number;
  kind: "callback" | "param" | "config" | "target";
  /** Plain text shown on hover. */
  tip: string;
}

export interface CallbackRegion {
  name: string;
  /** 0-based, inclusive. */
  startLine: number;
  endLine: number;
  calls: number;
}

export interface CodeAnnotations {
  annotations: Annotation[];
  callbacks: CallbackRegion[];
}

type Node = { type: string; start: number; end: number; [key: string]: any };

const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const MAX_TIP = 1400;

const ordinal = (i: number) => ["1st", "2nd", "3rd"][i] ?? `${i + 1}th`;
const lastName = (name: string) => name.split(".").pop()!;

/** Compact, readable rendering of a captured value for a tooltip. */
export function formatValue(value: Serialized | undefined, max = MAX_TIP): string {
  if (value === undefined) return "(not passed)";
  let text: string;
  try {
    text = JSON.stringify(
      value,
      (_key, v) => {
        if (v && typeof v === "object" && !Array.isArray(v) && typeof v.$t === "string") {
          switch (v.$t) {
            case "fn":
              return `ƒ ${v.name || "anonymous"}()`;
            case "undefined":
              return "undefined";
            case "el":
              return `<${v.desc}>`;
            case "removed":
              return `[removed: ${v.why}]`;
            case "promise":
              return "Promise";
            case "error":
              return `${v.name}: ${v.message}`;
            default:
              return v.v !== undefined ? String(v.v) : `[${v.desc ?? v.$t}]`;
          }
        }
        return v;
      },
      2,
    );
  } catch {
    text = String(value);
  }
  if (text === undefined) text = "undefined";
  return text.length > max ? text.slice(0, max) + "\n… (see the Components tab for the full value)" : text;
}

function keyName(node: Node | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

function children(node: Node): Node[] {
  const out: Node[] = [];
  for (const key in node) {
    if (key === "type" || key === "loc" || key === "start" || key === "end" || key === "range") continue;
    const value = node[key];
    if (!value || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child.type === "string") out.push(child);
    } else if (typeof value.type === "string") out.push(value);
  }
  return out;
}

function walk(node: Node, visit: (node: Node, parent: Node | undefined) => void, parent?: Node, depth = 0): void {
  if (depth > 400) return;
  visit(node, parent);
  for (const child of children(node)) walk(child, visit, node, depth + 1);
}

interface CallbackInfo {
  name: string;
  component: ComponentModel;
  invocations: Invocation[];
}

function describeOutcome(inv: Invocation): string {
  switch (inv.outcome) {
    case "returned":
      return `returned ${formatValue(inv.value, 300)}`;
    case "resolved":
      return `resolved with ${formatValue(inv.value, 300)}`;
    case "threw":
      return `threw ${inv.error?.name ?? "Error"}: ${inv.error?.message ?? ""}`;
    case "rejected":
      return `rejected with ${inv.error?.name ?? "Error"}: ${inv.error?.message ?? ""}`;
    default:
      return "has not finished";
  }
}

function callbackTip(info: CallbackInfo): string {
  const n = info.invocations.length;
  const head = `${info.name} — callback passed to ${info.component.label}`;
  if (n === 0) return `${head}\nNot called yet. Interact with the page (click the button) to see its values.`;
  const last = info.invocations[n - 1];
  return `${head}\nCalled ${n} time${n === 1 ? "" : "s"}. Last call ${describeOutcome(last)}`;
}

/** A call in the code that is known, from a runtime stack frame, to be a particular SDK call. */
export interface KnownCall {
  /** Position of the call among all calls in the code, in walk order (see `callIndexAt`). */
  callIndex: number;
  /** How many calls the code has; the mapping is only trusted when the displayed text has as many. */
  totalCalls: number;
  component: ComponentModel;
  /** `create` for the call that made the component, otherwise the method name (`render`). */
  kind: "create" | "render";
}

export interface AnnotateOptions {
  /** The text is the source of this one callback (as the SDK received it), not surrounding code. */
  rootCallback?: string;
  /** Calls identified by position rather than by name: works however the code names the SDK. */
  knownCalls?: KnownCall[];
}

const isCall = (node: Node) => node.type === "CallExpression" || node.type === "NewExpression";

/**
 * Finds the call at a character offset (as reported by a stack frame) and returns its index among
 * all calls in the code. Formatting keeps calls in the same order, so the index identifies the same
 * call in the pretty-printed text.
 */
export function callIndexAt(code: string, offset: number): { callIndex: number; totalCalls: number } | undefined {
  const parsed = parseProgram(code);
  if (!parsed) return undefined;
  let index = -1;
  let best: { node: Node; index: number } | undefined;
  walk(parsed.ast as Node, (node) => {
    if (!isCall(node)) return;
    index++;
    if (node.start <= offset && offset < node.end && (!best || node.end - node.start <= best.node.end - best.node.start)) {
      // The frame points into the callee (`a.b` of `a.b(…)`), not into the arguments.
      const callee = node.callee as Node | undefined;
      if (!callee || offset < callee.end + 1) best = { node, index };
    }
  });
  return best ? { callIndex: best.index, totalCalls: index + 1 } : undefined;
}

export function annotateCode(text: string, components: ComponentModel[], options: AnnotateOptions = {}): CodeAnnotations {
  const empty: CodeAnnotations = { annotations: [], callbacks: [] };
  if (!text || components.length === 0 || text.length > 200_000) return empty;

  let ast: Node | undefined;
  let shift = 0;
  if (options.rootCallback) {
    // A lone function: `function (a) {}`, `(a) => {}`, or a method `name(a) {}`.
    for (const [prefix, suffix] of [["(", ")"], ["({", "})"]] as const) {
      const parsed = parseProgram(prefix + text + suffix);
      if (parsed && parsed.mode !== "loose") {
        ast = parsed.ast as Node;
        shift = prefix.length;
        break;
      }
    }
  }
  if (!ast) {
    const parsed = parseProgram(text);
    if (!parsed) return empty;
    ast = parsed.ast as Node;
  }

  const callbacks = new Map<string, CallbackInfo>();
  for (const component of components) {
    for (const cb of component.callbacks) {
      const name = lastName(cb.name);
      if (callbacks.has(name)) continue;
      callbacks.set(name, { name, component, invocations: component.invocations.filter((i) => i.name === cb.name) });
    }
  }

  const annotations = new Map<number, Annotation>();
  const regions: CallbackRegion[] = [];
  const add = (node: Node, kind: Annotation["kind"], tip: string) => {
    const start = node.start - shift;
    const end = node.end - shift;
    if (start < 0 || end > text.length || end <= start) return;
    const existing = annotations.get(start);
    // A callback marker wins over a config marker on the same name.
    if (existing && (existing.kind === "callback" || kind !== "callback")) return;
    annotations.set(start, { start, end, kind, tip });
  };

  const lineOf = (() => {
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
    return (offset: number) => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= offset) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };
  })();
  const addRegion = (node: Node, info: CallbackInfo) => {
    const start = Math.max(0, node.start - shift);
    const end = Math.min(text.length, node.end - shift);
    if (end <= start) return;
    const region = { name: info.name, startLine: lineOf(start), endLine: lineOf(Math.max(start, end - 1)), calls: info.invocations.length };
    if (!regions.some((r) => r.name === region.name && r.startLine === region.startLine)) regions.push(region);
  };

  // Functions declared in this code, so `createOrder: handler` can be followed to `function handler`.
  const declared = new Map<string, Node>();
  walk(ast, (node) => {
    if (node.type === "FunctionDeclaration" && node.id?.name) declared.set(node.id.name, node);
    else if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init && FUNCTION_TYPES.has(node.init.type)) {
      declared.set(node.id.name, node.init);
    }
  });

  const annotatedFunctions = new Set<Node>();
  const annotateParams = (fn: Node, info: CallbackInfo) => {
    if (annotatedFunctions.has(fn)) return;
    annotatedFunctions.add(fn);
    const calls = info.invocations.length;
    const last = calls ? info.invocations[calls - 1] : undefined;
    const tips = new Map<string, string>();
    const bind = (pattern: Node | undefined, describe: string, value: () => Serialized | undefined) => {
      if (!pattern) return;
      if (pattern.type === "AssignmentPattern") return bind(pattern.left, describe, value);
      if (pattern.type === "Identifier") {
        tips.set(
          pattern.name,
          last
            ? `${pattern.name} — ${describe}${calls > 1 ? ` (last of ${calls} calls)` : ""}\n${formatValue(value())}`
            : `${pattern.name} — ${describe}\n${info.name} has not been called yet, so there is no value to show.`,
        );
      } else if (pattern.type === "ObjectPattern") {
        for (const prop of pattern.properties ?? []) {
          if (prop.type !== "Property") continue;
          const key = keyName(prop.key);
          if (!key) continue;
          bind(prop.value, `${key} from the ${describe}`, () => {
            const parent = value();
            return isPlainSerialized(parent) ? parent[key] : undefined;
          });
        }
      }
    };
    (fn.params ?? []).forEach((param: Node, i: number) => bind(param, `${ordinal(i)} argument of ${info.name}`, () => last?.args[i]));
    // `return`: what the callback handed back to the SDK on its last call.
    if (last) {
      const visitReturns = (node: Node, depth = 0) => {
        if (depth > 200) return;
        for (const child of children(node)) {
          if (FUNCTION_TYPES.has(child.type)) continue; // a nested function's returns are its own
          if (child.type === "ReturnStatement" && child.argument) {
            add({ ...child, end: child.start + 6 }, "param", `return — what ${info.name} gave back to the SDK${calls > 1 ? ` (last of ${calls} calls)` : ""}
Last call ${describeOutcome(last)}`);
          }
          visitReturns(child, depth + 1);
        }
      };
      if (fn.body) visitReturns(fn.body);
    }
    if (tips.size === 0) return;
    // A nested function that declares the same name (very common in minified code, where every
    // function reuses `e`, `t`, `n`) has its own variable: the recorded value does not apply there.
    const declaredNames = (pattern: Node | undefined, out: Set<string>) => {
      if (!pattern) return;
      if (pattern.type === "Identifier") out.add(pattern.name);
      else if (pattern.type === "AssignmentPattern") declaredNames(pattern.left, out);
      else if (pattern.type === "RestElement") declaredNames(pattern.argument, out);
      else if (pattern.type === "ArrayPattern") for (const el of pattern.elements ?? []) declaredNames(el, out);
      else if (pattern.type === "ObjectPattern") for (const prop of pattern.properties ?? []) declaredNames(prop.type === "Property" ? prop.value : prop.argument, out);
    };
    const localNames = (inner: Node): Set<string> => {
      const names = new Set<string>();
      for (const param of inner.params ?? []) declaredNames(param, names);
      if (inner.id?.name && inner.type === "FunctionExpression") names.add(inner.id.name);
      const scan = (node: Node, depth = 0) => {
        if (depth > 200) return;
        for (const child of children(node)) {
          if (FUNCTION_TYPES.has(child.type)) {
            if (child.type === "FunctionDeclaration" && child.id?.name) names.add(child.id.name);
            continue;
          }
          if (child.type === "VariableDeclarator") declaredNames(child.id, names);
          else if (child.type === "CatchClause") declaredNames(child.param, names);
          scan(child, depth + 1);
        }
      };
      if (inner.body) scan(inner.body);
      return names;
    };
    const mark = (node: Node, parent: Node | undefined, active: Set<string>, depth: number) => {
      if (depth > 400) return;
      if (node !== fn && FUNCTION_TYPES.has(node.type)) {
        const shadowed = localNames(node);
        if (Array.from(active).some((name) => shadowed.has(name))) {
          active = new Set(Array.from(active).filter((name) => !shadowed.has(name)));
          if (active.size === 0) return;
        }
      }
      if (node.type === "Identifier" && active.has(node.name)) {
        const isMemberName = parent?.type === "MemberExpression" && parent.property === node && !parent.computed;
        const isKey = parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand && parent.value !== node;
        if (!isMemberName && !isKey) add(node, "param", tips.get(node.name)!);
      }
      for (const child of children(node)) mark(child, node, active, depth + 1);
    };
    // A parameter the callback itself re-declares (`var e`) is still that parameter.
    mark(fn, undefined, new Set(tips.keys()), 0);
  };

  const markCallback = (key: Node, whole: Node, value: Node | undefined, info: CallbackInfo) => {
    add(key, "callback", callbackTip(info));
    let fn = value;
    if (fn?.type === "Identifier") fn = declared.get(fn.name);
    if (fn && FUNCTION_TYPES.has(fn.type)) {
      annotateParams(fn, info);
      addRegion(fn === value ? whole : fn, info);
      if (fn !== value) addRegion(whole, info);
    } else {
      addRegion(whole, info);
    }
  };

  const configTip = (key: string, value: Serialized, component: ComponentModel) =>
    `${key} — option passed to ${component.label}\n${formatValue(value)}`;
  const annotateConfigObject = (object: Node, component: ComponentModel, config: Serialized = component.config, path = "") => {
    if (!isPlainSerialized(config)) return;
    for (const prop of object.properties ?? []) {
      if (prop.type !== "Property" || prop.computed) continue;
      const key = keyName(prop.key);
      if (!key || (!path && callbacks.has(key)) || !(key in config)) continue;
      const value = config[key];
      if (isMarker(value, "fn")) continue;
      const tip = configTip(path + key, value, component);
      add(prop.key, "config", tip);
      const expr = prop.value as Node | undefined;
      if (!expr || expr === prop.key) continue;
      if (expr.type === "ObjectExpression") annotateConfigObject(expr, component, value, `${path}${key}.`);
      // The variable or expression that supplied the value: `currency: c`, `amount: cart.total`.
      else if (expr.type !== "Literal" && !FUNCTION_TYPES.has(expr.type) && expr.end - expr.start <= 120) add(expr, "config", tip);
    }
  };
  const annotateConfigArg = (arg: Node | undefined, component: ComponentModel) => {
    if (!arg) return;
    if (arg.type === "ObjectExpression") annotateConfigObject(arg, component);
    else if (!FUNCTION_TYPES.has(arg.type) && arg.type !== "Literal" && arg.end - arg.start <= 120) {
      add(arg, "config", `${text.slice(arg.start - shift, arg.end - shift)} — the options passed to ${component.label}\n${formatValue(component.config)}`);
    }
  };
  const targetTip = (component: ComponentModel) => {
    const call = renders(component)[0];
    if (!call) return undefined;
    const target = call.target;
    const state = !target ? "" : !target.exists ? "not found in the page" : target.visible === false ? `found, but hidden (${target.hiddenReason ?? "not visible"})` : "found and visible";
    return `render target of ${component.label}\n${target?.selector || formatValue(call.args[0])}${state ? `\n${state}` : ""}`;
  };

  const byApi = new Map<string, ComponentModel>();
  for (const c of components) if (!byApi.has(lastName(c.api))) byApi.set(lastName(c.api), c);
  const rendered = components.find((c) => renders(c).length > 0);

  if (options.rootCallback) {
    const info = callbacks.get(lastName(options.rootCallback));
    let root: Node | undefined;
    walk(ast, (node) => {
      if (!root && FUNCTION_TYPES.has(node.type)) root = node;
    });
    if (info && root) annotateParams(root, info);
  }

  // Calls identified by position, when the displayed text has the same calls as the analysed code.
  if (options.knownCalls?.length) {
    const calls: Node[] = [];
    walk(ast, (node) => {
      if (isCall(node)) calls.push(node);
    });
    for (const known of options.knownCalls) {
      if (calls.length !== known.totalCalls) continue;
      const arg = calls[known.callIndex]?.arguments?.[0] as Node | undefined;
      if (!arg) continue;
      if (known.kind === "create") annotateConfigArg(arg, known.component);
      else {
        const tip = targetTip(known.component);
        if (tip) add(arg, "target", tip);
      }
    }
  }

  walk(ast, (node) => {
    switch (node.type) {
      case "Property":
      case "MethodDefinition":
      case "PropertyDefinition": {
        if (node.computed) break;
        const name = keyName(node.key);
        const info = name ? callbacks.get(name) : undefined;
        if (info && !options.rootCallback) markCallback(node.key, node, node.value, info);
        break;
      }
      case "AssignmentExpression": {
        const left = node.left as Node;
        if (left?.type !== "MemberExpression" || left.computed) break;
        const info = callbacks.get(keyName(left.property) ?? "");
        if (info && !options.rootCallback) markCallback(left.property, node, node.right, info);
        break;
      }
      case "ObjectExpression": {
        // An object that defines one of the callbacks is the config object.
        const owner = (node.properties ?? [])
          .map((p: Node) => (p.type === "Property" && !p.computed ? callbacks.get(keyName(p.key) ?? "") : undefined))
          .find(Boolean) as CallbackInfo | undefined;
        if (owner) annotateConfigObject(node, owner.component);
        break;
      }
      case "CallExpression":
      case "NewExpression": {
        const callee = node.callee as Node | undefined;
        const name = callee?.type === "MemberExpression" && !callee.computed ? keyName(callee.property) : callee?.type === "Identifier" ? callee.name : undefined;
        if (!name) break;
        const arg = node.arguments?.[0] as Node | undefined;
        const component = byApi.get(name);
        if (component && arg) annotateConfigArg(arg, component);
        if (name === "render" && rendered && arg) {
          const tip = targetTip(rendered);
          if (tip) add(arg, "target", tip);
        }
        break;
      }
    }
  });

  return {
    annotations: Array.from(annotations.values()).sort((a, b) => a.start - b.start),
    callbacks: regions.sort((a, b) => a.startLine - b.startLine),
  };
}

function escapeAttr(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Wraps annotated ranges of highlighted HTML (as produced by highlight.js) in marker spans. Offsets
 * refer to the plain text; tags are skipped and each character entity counts as one character.
 */
export function applyAnnotations(html: string, annotations: Annotation[]): string {
  if (annotations.length === 0) return html;
  const sorted = annotations.slice().sort((a, b) => a.start - b.start);
  let out = "";
  let offset = 0;
  let next = 0;
  let open: Annotation | null = null;
  const openTag = (a: Annotation) => `<span class="ann ann-${a.kind}" data-tip="${escapeAttr(a.tip)}">`;
  let i = 0;
  while (i < html.length) {
    const ch = html[i];
    if (ch === "<") {
      // Keep marker spans properly nested: close before a tag and reopen after it.
      const close = html.indexOf(">", i);
      const tag = close === -1 ? html.slice(i) : html.slice(i, close + 1);
      if (open) out += "</span>";
      out += tag;
      if (open) out += openTag(open);
      i += tag.length;
      continue;
    }
    while (next < sorted.length && sorted[next].start < offset) next++; // overlapping: skip
    if (!open && next < sorted.length && sorted[next].start === offset) {
      open = sorted[next++];
      out += openTag(open);
    }
    if (ch === "&") {
      const semi = html.indexOf(";", i);
      const entity = semi !== -1 && semi - i <= 8 ? html.slice(i, semi + 1) : ch;
      out += entity;
      i += entity.length;
    } else {
      out += ch;
      i++;
    }
    offset++;
    if (open && offset >= open.end) {
      out += "</span>";
      open = null;
    }
  }
  if (open) out += "</span>";
  return out;
}

/** Character offset inside a finding's code of the position a stack frame points at. */
function frameOffset(finding: StaticFinding, frame: Frame): number | undefined {
  if (!findingContainsFrame(finding, frame)) return undefined;
  const lines = frame.line - finding.start.line;
  if (lines === 0) return frame.col - finding.start.col;
  let index = 0;
  for (let i = 0; i < lines; i++) {
    index = finding.code.indexOf("\n", index) + 1;
    if (index === 0) return undefined;
  }
  return index + frame.col - 1;
}

/**
 * Uses the stack frames recorded when components were created and rendered to pin down which calls
 * in a finding's code those were — independent of what the (minified) code calls anything.
 */
export function knownCallsFor(finding: StaticFinding, components: ComponentModel[]): KnownCall[] {
  const out: KnownCall[] = [];
  const locate = (stack: Frame[], component: ComponentModel, kind: KnownCall["kind"]) => {
    for (const frame of stack) {
      const offset = frameOffset(finding, frame);
      if (offset === undefined) continue;
      const found = callIndexAt(finding.code, offset);
      if (found) out.push({ ...found, component, kind });
      return;
    }
  };
  try {
    for (const component of components) {
      locate(component.stack, component, "create");
      const render = renders(component)[0];
      if (render) locate(render.stack, component, "render");
    }
  } catch {
    /* positions are best-effort */
  }
  return out;
}
