import * as acorn from "acorn";
import * as acornLoose from "acorn-loose";
import type { Frame } from "../shared/events";
import type { Detector } from "../detectors/types";
import type { OriginalLocation } from "./sourcemap";

/**
 * Static analysis of the page's (usually minified) scripts: finds SDK-related code and extracts
 * the enclosing function or object so it can be pretty-printed and read on its own.
 */

export interface ScriptSource {
  /** URL of the script, or of the HTML document for inline scripts. */
  url: string;
  content: string;
  /** For inline scripts: where the script text starts inside the document (1-based line, 0-based column). */
  lineOffset?: number;
  colOffset?: number;
  inlineIndex?: number;
}

export interface Position {
  /** 1-based, in the coordinates of the script URL (matches runtime stack traces). */
  line: number;
  /** 1-based. */
  col: number;
}

export interface StaticMatch {
  /** e.g. `call:Buttons`, `prop:createOrder`, `client-order:order.create`, `string:sdk-url`. */
  kind: string;
  label: string;
  line: number;
  col: number;
}

export interface StaticFinding {
  id: string;
  detector: string;
  scriptUrl: string;
  inlineIndex?: number;
  start: Position;
  end: Position;
  /** What the extracted code is: the enclosing function, an object literal, a statement… */
  enclosing: "function" | "object" | "call" | "statement" | "window";
  matches: StaticMatch[];
  kinds: string[];
  /** Raw (unformatted) source of the extracted code. */
  code: string;
  truncated: boolean;
  /**
   * `integration`: code that uses the SDK. `weak`: only names that are common outside the SDK
   * (`clientId`, `.loadScript()`…) with no mention of it nearby — usually unrelated code.
   */
  relevance: "integration" | "weak";
  /** Set when the code is the inside of a known wrapper library rather than merchant code. */
  library?: string;
  parseMode: "module" | "script" | "loose" | "text";
  /** Filled in by the panel. */
  pretty?: string;
  original?: OriginalLocation;
  runtimeComponentUids?: string[];
  /** Callbacks (e.g. `createOrder`) during which this code was seen making an API request. */
  requestCallbacks?: string[];
}

export interface AnalyzeOptions {
  /** Label for a finding made from a runtime position. */
  label?: string;
  /** Longest piece of (minified) code to extract as one finding. */
  maxExtract?: number;
  maxFindingsPerScript?: number;
}

type Node = acorn.Node & { [key: string]: any };

const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const STATEMENT_TYPES = new Set([
  "ExpressionStatement",
  "VariableDeclaration",
  "ReturnStatement",
  "IfStatement",
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
  "ClassDeclaration",
]);

const LIBRARY_SIGNATURES: { library: string; text: RegExp }[] = [
  {
    library: "braintree-web",
    text: /BRAINTREE_WEB_SDK|paypal_hermes|PAYPAL_SDK_SCRIPT_LOAD|braintree-web\//,
  },
  {
    library: "react-paypal-js",
    text: /data-react-paypal-script-id|usePayPalScriptReducer must be used within|Failed to render <PayPal|usePayPal must be used within a PayPalProvider|paypal-buttons-disabled/,
  },
  {
    library: "paypal-js",
    text: /data-js-sdk-library|Expected an options object\.|The window\.\S* global variable is not available|failed to load\. Check the HTTP status code|data-loading-state/,
  },
];

export function parseProgram(content: string): { ast: Node; mode: StaticFinding["parseMode"] } | null {
  const base = { ecmaVersion: "latest" as const, locations: true, allowHashBang: true };
  try {
    return { ast: acorn.parse(content, { ...base, sourceType: "module" }) as Node, mode: "module" };
  } catch {
    /* try the next mode */
  }
  try {
    return {
      ast: acorn.parse(content, {
        ...base,
        sourceType: "script",
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
      }) as Node,
      mode: "script",
    };
  } catch {
    /* try the tolerant parser */
  }
  try {
    return { ast: acornLoose.parse(content, { ...base, sourceType: "module" }) as Node, mode: "loose" };
  } catch {
    return null;
  }
}

/** Cheap check used to skip scripts that cannot contain anything relevant. */
export function mightBeRelevant(content: string, detector: Detector): boolean {
  return detector.staticPatterns.some((p) => p.text.test(content));
}

function propName(node: Node | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

function memberProp(node: Node): string | undefined {
  if (node.type !== "MemberExpression") return undefined;
  if (node.computed) return node.property?.type === "Literal" ? String(node.property.value) : undefined;
  return propName(node.property);
}

interface RawMatch {
  kind: string;
  label: string;
  node: Node;
  ancestors: Node[];
}

function collectMatches(ast: Node, detector: Detector): RawMatch[] {
  const names = detector.staticNames;
  const calls = new Set(names.calls);
  const properties = new Set(names.properties);
  const identifiers = new Set(names.identifiers);
  const matches: RawMatch[] = [];

  // Iterative walk with an explicit stack: minified bundles nest deeply enough to overflow
  // a recursive walker.
  const stack: { node: Node; ancestors: Node[] }[] = [{ node: ast, ancestors: [] }];
  while (stack.length) {
    const { node, ancestors } = stack.pop()!;
    const add = (kind: string, label: string) => matches.push({ kind, label, node, ancestors });

    switch (node.type) {
      case "CallExpression":
      case "NewExpression": {
        const callee = node.callee as Node | undefined;
        if (callee?.type === "MemberExpression") {
          const name = memberProp(callee);
          if (name) {
            const objectProp = callee.object ? memberProp(callee.object as Node) : undefined;
            if ((objectProp === "order" || objectProp === "subscription") && /^(create|capture|authorize|patch|get|revise|activate)$/.test(name)) {
              add(`client-order:${objectProp}.${name}`, `actions.${objectProp}.${name}()`);
            } else if (objectProp === "HostedFields" && (name === "render" || name === "isEligible")) {
              add(`call:HostedFields.${name}`, `HostedFields.${name}()`);
            } else if (calls.has(name) || names.callPrefixes.some((p) => name.startsWith(p))) {
              add(`call:${name}`, `.${name}()`);
            }
          }
        } else if (callee?.type === "Identifier" && calls.has(callee.name) && /^(loadScript|loadCustomScript|loadCoreSdkScript)$/.test(callee.name)) {
          add(`call:${callee.name}`, `${callee.name}()`);
        }
        break;
      }
      case "Property": {
        const name = node.computed ? undefined : propName(node.key);
        if (name && properties.has(name)) add(`prop:${name}`, name);
        break;
      }
      case "MemberExpression": {
        const name = memberProp(node);
        if (name && identifiers.has(name)) add(`ref:${name}`, name);
        break;
      }
      case "JSXIdentifier":
      case "Identifier": {
        // Unminified bundles keep component names as plain identifiers.
        if (identifiers.has(node.name)) {
          const parent = ancestors[ancestors.length - 1];
          const isDeclaration =
            parent &&
            ((parent.type === "MemberExpression" && parent.property === node) ||
              parent.type === "ImportSpecifier" ||
              parent.type === "ExportSpecifier");
          if (!isDeclaration) add(`ref:${node.name}`, node.name);
        }
        break;
      }
      case "Literal": {
        if (typeof node.value === "string") {
          for (const re of names.strings) {
            if (re.test(node.value)) {
              add("string:" + re.source.replace(/\\/g, "").slice(0, 24), JSON.stringify(node.value.slice(0, 80)));
              break;
            }
          }
        }
        break;
      }
      case "TemplateElement": {
        const raw = node.value?.raw;
        if (typeof raw === "string") {
          for (const re of names.strings) {
            if (re.test(raw)) {
              add("string:" + re.source.replace(/\\/g, "").slice(0, 24), "`" + raw.slice(0, 80) + "`");
              break;
            }
          }
        }
        break;
      }
    }

    const childAncestors = ancestors.concat(node);
    for (const key in node) {
      if (key === "type" || key === "loc" || key === "start" || key === "end" || key === "range") continue;
      const value = node[key];
      if (!value || typeof value !== "object") continue;
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) {
          const child = value[i];
          if (child && typeof child.type === "string") stack.push({ node: child, ancestors: childAncestors });
        }
      } else if (typeof value.type === "string") {
        stack.push({ node: value, ancestors: childAncestors });
      }
    }
  }
  return matches;
}

interface Extraction {
  start: number;
  end: number;
  node?: Node;
  enclosing: StaticFinding["enclosing"];
}

function chooseExtraction(match: RawMatch, contentLength: number, maxExtract: number): Extraction {
  const chain = match.ancestors.concat(match.node);
  const size = (n: Node) => n.end - n.start;

  // The largest enclosing function that is still small enough to read gives the most context.
  let best: Node | undefined;
  for (let i = chain.length - 1; i >= 0; i--) {
    const n = chain[i];
    if (FUNCTION_TYPES.has(n.type) && size(n) <= maxExtract) best = n;
    if (size(n) > maxExtract) break;
  }
  if (best) {
    // Include `const x = ` / `foo: ` around a function expression when that is cheap.
    const idx = chain.indexOf(best);
    const parent = chain[idx - 1];
    const grand = chain[idx - 2];
    if (parent && grand && parent.type === "VariableDeclarator" && grand.type === "VariableDeclaration" && grand.declarations.length === 1 && size(grand) <= maxExtract) {
      return { start: grand.start, end: grand.end, node: grand, enclosing: "function" };
    }
    if (parent && (parent.type === "Property" || parent.type === "MethodDefinition") && size(parent) <= maxExtract) {
      return { start: parent.start, end: parent.end, node: parent, enclosing: "function" };
    }
    return { start: best.start, end: best.end, node: best, enclosing: "function" };
  }

  // No readable enclosing function (top-level code or a huge module wrapper): fall back to the
  // largest statement, then call, then object literal that fits.
  const pick = (test: (n: Node) => boolean): Node | undefined => {
    let found: Node | undefined;
    for (let i = chain.length - 1; i >= 0; i--) {
      const n = chain[i];
      if (size(n) > maxExtract) break;
      if (test(n)) found = n;
    }
    return found;
  };
  const statement = pick((n) => STATEMENT_TYPES.has(n.type));
  if (statement) return { start: statement.start, end: statement.end, node: statement, enclosing: "statement" };
  const call = pick((n) => n.type === "CallExpression" || n.type === "NewExpression");
  if (call) return { start: call.start, end: call.end, node: call, enclosing: "call" };
  const object = pick((n) => n.type === "ObjectExpression");
  if (object) return { start: object.start, end: object.end, node: object, enclosing: "object" };

  const half = Math.floor(maxExtract / 4);
  return {
    start: Math.max(0, match.node.start - half),
    end: Math.min(contentLength, match.node.end + half),
    enclosing: "window",
  };
}

/** Converts a character offset into a line/column, with a cached line index. */
function makeLocator(content: string, lineOffset = 0, colOffset = 0) {
  const lineStarts = [0];
  for (let i = 0; i < content.length; i++) if (content.charCodeAt(i) === 10) lineStarts.push(i + 1);
  return (offset: number): Position => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    const line = lo + 1;
    const col = offset - lineStarts[lo] + 1;
    return { line: line + lineOffset, col: line === 1 ? col + colOffset : col };
  };
}

/** Whether a finding's matches are specific to the SDK, or only generic names without context. */
function relevanceOf(kinds: string[], code: string, detector: Detector): StaticFinding["relevance"] {
  const generic = new Set(detector.staticNames.genericKinds);
  const isGeneric = (kind: string) =>
    generic.has(kind) || kind.startsWith("string:") || kind.startsWith("text:") || kind.startsWith("client-order:");
  if (kinds.some((k) => !isGeneric(k))) return "integration";
  return detector.staticNames.context.test(code) ? "integration" : "weak";
}

function hash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

export function analyzeSource(source: ScriptSource, detector: Detector, options: AnalyzeOptions = {}): StaticFinding[] {
  const maxExtract = options.maxExtract ?? 6000;
  const maxFindings = options.maxFindingsPerScript ?? 60;
  const { content } = source;
  if (!content || !mightBeRelevant(content, detector)) return [];

  const locate = makeLocator(content, (source.lineOffset ?? 1) - 1, source.colOffset ?? 0);
  const parsed = parseProgram(content);
  if (!parsed) return textFallback(source, detector, locate, maxExtract);

  const raw = collectMatches(parsed.ast, detector);
  if (raw.length === 0) return [];

  // Group matches by extraction range.
  const groups = new Map<string, { extraction: Extraction; matches: RawMatch[] }>();
  for (const match of raw) {
    const extraction = chooseExtraction(match, content.length, maxExtract);
    const key = `${extraction.start}:${extraction.end}`;
    const group = groups.get(key);
    if (group) group.matches.push(match);
    else groups.set(key, { extraction, matches: [match] });
  }

  // Merge extractions contained in (or overlapping) a larger one.
  const ordered = Array.from(groups.values()).sort(
    (a, b) => a.extraction.start - b.extraction.start || b.extraction.end - a.extraction.end,
  );
  const merged: typeof ordered = [];
  for (const group of ordered) {
    const last = merged[merged.length - 1];
    if (last && group.extraction.start >= last.extraction.start && group.extraction.end <= last.extraction.end) {
      last.matches.push(...group.matches);
    } else {
      merged.push({ extraction: group.extraction, matches: [...group.matches] });
    }
  }

  const findings: StaticFinding[] = [];
  for (const { extraction, matches } of merged) {
    const code = content.slice(extraction.start, extraction.end);
    const kinds = Array.from(new Set(matches.map((m) => m.kind)));
    // A lone generic reference is not worth showing.
    if (kinds.every((k) => k.startsWith("string:")) && !/paypal/i.test(code)) continue;
    const library = LIBRARY_SIGNATURES.find((sig) => sig.text.test(code))?.library;
    const seen = new Set<string>();
    const staticMatches: StaticMatch[] = [];
    for (const m of matches.sort((a, b) => a.node.start - b.node.start)) {
      const pos = locate(m.node.start);
      const key = `${m.kind}@${pos.line}:${pos.col}`;
      if (seen.has(key)) continue;
      seen.add(key);
      staticMatches.push({ kind: m.kind, label: m.label, line: pos.line, col: pos.col });
    }
    const start = locate(extraction.start);
    findings.push({
      id: `${hash(source.url + "#" + (source.inlineIndex ?? ""))}-${extraction.start}`,
      detector: detector.id,
      scriptUrl: source.url,
      inlineIndex: source.inlineIndex,
      start,
      end: locate(extraction.end),
      enclosing: extraction.enclosing,
      matches: staticMatches,
      kinds,
      relevance: relevanceOf(kinds, code, detector),
      code,
      truncated: false,
      library,
      parseMode: parsed.mode,
    });
  }

  findings.sort((a, b) => score(b) - score(a));
  return findings.slice(0, maxFindings);
}

/** Merchant code with real SDK calls first; library internals and string-only hits last. */
function score(f: StaticFinding): number {
  let s = 0;
  if (!f.library) s += 100;
  if (f.relevance === "integration") s += 200;
  for (const kind of f.kinds) {
    if (kind.startsWith("call:")) s += 20;
    else if (kind.startsWith("client-order:")) s += 15;
    else if (kind.startsWith("prop:")) s += 8;
    else if (kind.startsWith("ref:")) s += 6;
    else s += 1;
  }
  return s;
}

/** Last resort when a script cannot be parsed at all: show the text around each pattern hit. */
function textFallback(
  source: ScriptSource,
  detector: Detector,
  locate: (offset: number) => Position,
  maxExtract: number,
): StaticFinding[] {
  const findings: StaticFinding[] = [];
  const half = Math.floor(maxExtract / 6);
  let lastEnd = -1;
  for (const pattern of detector.staticPatterns) {
    const re = new RegExp(pattern.text.source, pattern.text.flags.includes("g") ? pattern.text.flags : pattern.text.flags + "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(source.content)) && findings.length < 20) {
      if (m.index < lastEnd) continue;
      const start = Math.max(0, m.index - half);
      const end = Math.min(source.content.length, m.index + m[0].length + half);
      lastEnd = end;
      const pos = locate(m.index);
      findings.push({
        id: `${hash(source.url)}-t${m.index}`,
        detector: detector.id,
        scriptUrl: source.url,
        inlineIndex: source.inlineIndex,
        start: locate(start),
        end: locate(end),
        enclosing: "window",
        matches: [{ kind: `text:${pattern.id}`, label: pattern.label, line: pos.line, col: pos.col }],
        kinds: [`text:${pattern.id}`],
        relevance: relevanceOf([`text:${pattern.id}`], source.content.slice(start, end), detector),
        code: source.content.slice(start, end),
        truncated: true,
        parseMode: "text",
      });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return findings;
}

/**
 * Extracts the code around a position reported by a runtime stack frame: the function that made
 * an SDK call. Used when no pattern-based finding covers the call site (aliased or indirect calls).
 */
export function extractAtPosition(
  source: ScriptSource,
  pos: Position,
  detector: Detector,
  options: AnalyzeOptions = {},
): StaticFinding | undefined {
  const maxExtract = options.maxExtract ?? 6000;
  const label = options.label ?? "SDK call seen at runtime";
  const { content } = source;
  const lineOffset = (source.lineOffset ?? 1) - 1;
  const localLine = pos.line - lineOffset;
  if (localLine < 1) return undefined;
  let lineStart = 0;
  for (let i = 1; i < localLine; i++) {
    const next = content.indexOf("\n", lineStart);
    if (next === -1) return undefined;
    lineStart = next + 1;
  }
  const offset = lineStart + pos.col - 1 - (localLine === 1 ? (source.colOffset ?? 0) : 0);
  if (offset < 0 || offset >= content.length) return undefined;

  const parsed = parseProgram(content);
  if (!parsed) return undefined;

  // Walk down to the innermost node containing the offset.
  const chain: Node[] = [parsed.ast];
  for (;;) {
    const node = chain[chain.length - 1];
    let next: Node | undefined;
    for (const key in node) {
      if (key === "type" || key === "loc" || key === "start" || key === "end" || key === "range") continue;
      const value = node[key];
      if (!value || typeof value !== "object") continue;
      const children: any[] = Array.isArray(value) ? value : [value];
      for (const child of children) {
        if (child && typeof child.type === "string" && child.start <= offset && offset < child.end) {
          next = child;
          break;
        }
      }
      if (next) break;
    }
    if (!next) break;
    chain.push(next);
  }
  if (chain.length < 2) return undefined;

  const extraction = chooseExtraction(
    { kind: "runtime:call-site", label, node: chain[chain.length - 1], ancestors: chain.slice(0, -1) },
    content.length,
    maxExtract,
  );
  const locate = makeLocator(content, lineOffset, source.colOffset ?? 0);
  const code = content.slice(extraction.start, extraction.end);
  return {
    id: `${hash(source.url + "#" + (source.inlineIndex ?? ""))}-${extraction.start}`,
    detector: detector.id,
    scriptUrl: source.url,
    inlineIndex: source.inlineIndex,
    start: locate(extraction.start),
    end: locate(extraction.end),
    enclosing: extraction.enclosing,
    matches: [{ kind: "runtime:call-site", label, line: pos.line, col: pos.col }],
    kinds: ["runtime:call-site"],
    relevance: "integration",
    code,
    truncated: extraction.enclosing === "window",
    library: LIBRARY_SIGNATURES.find((sig) => sig.text.test(code))?.library,
    parseMode: parsed.mode,
  };
}

/** Splits an HTML document into its inline scripts, keeping each script's position in the document. */
export function extractInlineScripts(html: string, url: string): ScriptSource[] {
  const out: ScriptSource[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  const locate = makeLocator(html);
  let m: RegExpExecArray | null;
  let index = 0;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    if (/\bsrc\s*=/.test(attrs)) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase();
    if (type && !/javascript|ecmascript|module/.test(type)) {
      index++;
      continue;
    }
    const content = m[2];
    if (content.trim()) {
      const offset = m.index + m[0].indexOf(">") + 1;
      const pos = locate(offset);
      out.push({ url, content, lineOffset: pos.line, colOffset: pos.col - 1, inlineIndex: index });
    }
    index++;
  }
  return out;
}

export function comparePosition(a: Position, b: Position): number {
  return a.line - b.line || a.col - b.col;
}

function sameScript(a: string, b: string): boolean {
  if (a === b) return true;
  const strip = (u: string) => u.split("#")[0];
  return strip(a) === strip(b);
}

/** True when a runtime stack frame points inside the code of a static finding. */
export function findingContainsFrame(finding: StaticFinding, frame: Frame): boolean {
  if (!sameScript(finding.scriptUrl, frame.url)) return false;
  const pos = { line: frame.line, col: frame.col };
  return comparePosition(finding.start, pos) <= 0 && comparePosition(pos, finding.end) <= 0;
}

/** Finds the smallest finding that contains any of the given frames (innermost frame first). */
export function findingForFrames(findings: StaticFinding[], frames: Frame[]): StaticFinding | undefined {
  for (const frame of frames) {
    let best: StaticFinding | undefined;
    for (const f of findings) {
      if (!findingContainsFrame(f, frame)) continue;
      if (!best || f.code.length < best.code.length) best = f;
    }
    if (best) return best;
  }
  return undefined;
}
