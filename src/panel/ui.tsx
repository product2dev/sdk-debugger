import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import hljs from "highlight.js/lib/core";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import type { Serialized } from "../shared/events";
import { isMarker } from "../shared/serialize";
import { decodeToken } from "../shared/jwt";
import { prettyPrint } from "../analysis/pretty";
import { applyAnnotations, type CodeAnnotations } from "../analysis/annotate";

hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // DevTools panels are often not allowed to use the async clipboard API.
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

export function downloadText(filename: string, text: string, type: string): void {
  downloadBlob(filename, new Blob([text], { type }));
}

export function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function CopyButton({ text, label = "Copy" }: { text: string | (() => string); label?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  return (
    <button
      class="btn small"
      type="button"
      onClick={async (e) => {
        e.stopPropagation();
        const ok = await copyText(typeof text === "function" ? text() : text);
        setState(ok ? "done" : "failed");
        setTimeout(() => setState("idle"), 1400);
      }}
    >
      {state === "done" ? "Copied" : state === "failed" ? "Copy failed" : label}
    </button>
  );
}

export function CodeBlock({
  code,
  lang = "javascript",
  pretty = false,
  startLine,
  highlightLine,
  testId,
  annotate,
  explainEmpty,
  reveal,
}: {
  code: string;
  lang?: "javascript" | "json" | "text";
  pretty?: boolean;
  startLine?: number;
  highlightLine?: number;
  testId?: string;
  /** Links the displayed text to runtime data: callback regions and hover values. */
  annotate?: (text: string) => CodeAnnotations;
  /** Say so when no runtime values could be matched to the code. */
  explainEmpty?: boolean;
  /** Scrolls to (and flashes) a match of this pattern in the displayed text; a new `n` moves to the next match. */
  reveal?: { pattern: string; n: number } | null;
}) {
  const [flash, setFlash] = useState<{ line: number; key: number } | null>(null);
  const [formatted, setFormatted] = useState<string | null>(null);
  const [tip, setTip] = useState<{ text: string; left: number; top?: number; bottom?: number } | null>(null);
  const preRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let alive = true;
    setFormatted(null);
    if (pretty) {
      prettyPrint(code).then((out) => {
        if (alive) setFormatted(out);
      });
    }
    return () => {
      alive = false;
    };
  }, [code, pretty]);

  const text = pretty ? (formatted ?? code) : code;
  const notes = useMemo<CodeAnnotations | null>(() => {
    if (!annotate || (pretty && formatted === null)) return null;
    try {
      return annotate(text);
    } catch {
      return null;
    }
  }, [text, annotate, pretty, formatted]);
  const html = useMemo(() => {
    if (lang === "text" || text.length > 200_000) return null;
    try {
      const highlighted = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
      return notes ? applyAnnotations(highlighted, notes.annotations) : highlighted;
    } catch {
      return null;
    }
  }, [text, lang, notes]);

  const showTip = (event: MouseEvent) => {
    const el = (event.target as HTMLElement | null)?.closest?.("[data-tip]") as HTMLElement | null;
    if (!el) return setTip(null);
    const rect = el.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - 468));
    // Below the name when there is room, otherwise above it.
    if (rect.bottom + 220 < window.innerHeight || rect.top < 240) setTip({ text: el.dataset.tip ?? "", left, top: rect.bottom + 4 });
    else setTip({ text: el.dataset.tip ?? "", left, bottom: window.innerHeight - rect.top + 4 });
  };
  const scrollToLine = (line: number) => {
    const pre = preRef.current;
    if (!pre) return;
    const lineHeight = parseFloat(getComputedStyle(pre).lineHeight) || 17;
    // Leave a few lines of context above the target.
    pre.scrollTop = Math.max(0, line * lineHeight - lineHeight * 3);
    pre.scrollIntoView({ block: "nearest" });
  };

  useEffect(() => {
    if (!reveal || (pretty && formatted === null)) return;
    let re: RegExp;
    try {
      re = new RegExp(reveal.pattern, "g");
    } catch {
      return;
    }
    const hits: number[] = [];
    for (let m = re.exec(text); m && hits.length < 200; m = re.exec(text)) {
      hits.push(m.index);
      if (m[0].length === 0) re.lastIndex++;
    }
    if (hits.length === 0) return;
    const index = hits[reveal.n % hits.length];
    let line = 0;
    for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
    scrollToLine(line);
    setFlash({ line, key: reveal.n });
  }, [reveal?.pattern, reveal?.n, text]);

  const lines = startLine !== undefined ? text.split("\n").length : 0;
  return (
    <div class="code" data-testid={testId} data-ready={pretty ? String(formatted !== null) : "true"}>
      <div class="code-actions">
        <CopyButton text={text} />
      </div>
      {notes && notes.callbacks.length > 0 && (
        <div class="code-legend" data-testid="callback-legend">
          <span class="muted">Callbacks in this code:</span>
          {notes.callbacks.map((cb) => (
            <button type="button" class="legend-chip" onClick={() => scrollToLine(cb.startLine)} title="Scroll to this callback">
              {cb.name}
              <span class="muted"> {cb.calls === 0 ? "not called yet" : `called ${cb.calls}×`}</span>
            </button>
          ))}
          {notes.annotations.length > 0 && <span class="legend-help"><span class="ann-sample">underlined</span> names have a recorded value: hover to see it.</span>}
        </div>
      )}
      {notes && notes.callbacks.length === 0 && notes.annotations.length > 0 && (
        <div class="code-legend">
          <span class="legend-help"><span class="ann-sample">underlined</span> names have a recorded value: hover to see it.</span>
        </div>
      )}
      {notes && explainEmpty && notes.callbacks.length === 0 && notes.annotations.length === 0 && (
        <div class="code-legend" data-testid="no-values">
          <span class="muted">
            No recorded values could be matched to this code. Only values passed to or from the SDK are recorded (options, callback arguments, return values), not other local variables.
          </span>
        </div>
      )}
      <pre ref={preRef} onMouseOver={notes ? showTip : undefined} onMouseLeave={notes ? () => setTip(null) : undefined}>
        {startLine !== undefined && (
          <span class="gutter" aria-hidden="true">
            {Array.from({ length: lines }, (_, i) => (
              <span class={startLine + i === highlightLine ? "hit" : ""}>{startLine + i}</span>
            ))}
          </span>
        )}
        <span class="code-wrap">
          {notes?.callbacks.map((cb) => (
            <span
              class="cb-band"
              data-testid="callback-band"
              data-name={cb.name}
              style={{ top: `calc(${cb.startLine} * 1.5em)`, height: `calc(${cb.endLine - cb.startLine + 1} * 1.5em)` }}
            />
          ))}
          {flash && <span class="flash-band" key={flash.key} data-testid="flash-band" data-line={flash.line} style={{ top: `calc(${flash.line} * 1.5em)` }} />}
          {html !== null ? <code class="hljs" dangerouslySetInnerHTML={{ __html: html }} /> : <code>{text}</code>}
        </span>
      </pre>
      {tip && (
        <div class="value-tip" data-testid="value-tip" style={{ left: `${tip.left}px`, top: tip.top !== undefined ? `${tip.top}px` : undefined, bottom: tip.bottom !== undefined ? `${tip.bottom}px` : undefined }}>
          {tip.text}
        </div>
      )}
    </div>
  );
}

export function Section({
  title,
  count,
  open = true,
  children,
  right,
  testId,
}: {
  title: ComponentChildren;
  count?: number;
  open?: boolean;
  children: ComponentChildren;
  right?: ComponentChildren;
  testId?: string;
}) {
  return (
    <details class="section" open={open} data-testid={testId}>
      <summary>
        <span class="section-title">{title}</span>
        {count !== undefined && <span class="pill">{count}</span>}
        {right && <span class="section-right">{right}</span>}
      </summary>
      <div class="section-body">{children}</div>
    </details>
  );
}

export function Badge({ kind, children }: { kind: string; children: ComponentChildren }) {
  return <span class={`badge ${kind}`}>{children}</span>;
}

function preview(value: Serialized): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value.length > 60 ? value.slice(0, 60) + "…" : value);
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) return `Array(${value.length})`;
  if (isMarker(value)) return markerText(value);
  const keys = Object.keys(value);
  return `{${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", …" : ""}}`;
}

function markerText(m: { [k: string]: Serialized }): string {
  switch (m.$t) {
    case "fn":
      return `ƒ ${m.name || "(anonymous)"}()`;
    case "undefined":
      return "undefined";
    case "el":
      return `<${m.desc}>`;
    case "promise":
      return "Promise";
    case "cycle":
      return "[circular]";
    case "error":
      return `${m.name}: ${m.message}`;
    case "removed":
      return `[removed: ${m.why}]`;
    case "sdk-object":
      return `SDK object { ${Array.isArray(m.methods) ? m.methods.join(", ") : ""} }`;
    case "max-depth":
      return `${m.desc ?? "Object"} …`;
    case "more":
      return `… ${m.count} more`;
    case "date":
    case "regexp":
    case "bigint":
    case "symbol":
    case "number":
      return String(m.v);
    default:
      return `[${m.$t}${m.desc ? " " + m.desc : ""}]`;
  }
}

/** Collapsible viewer for captured values. */
export function ValueTree({ value, name, depth = 0, openDepth = 1 }: { value: Serialized; name?: string; depth?: number; openDepth?: number }) {
  const [open, setOpen] = useState(depth < openDepth);
  const label = name !== undefined ? <span class="k">{name}: </span> : null;

  // A token that carries JSON (a JWT, or base64 JSON) opens up to show what is inside it.
  const token = typeof value === "string" ? decodeToken(value) : null;
  if (token && typeof value === "string") {
    const expired = token.times.expires !== undefined && Date.parse(token.times.expires) < Date.now();
    return (
      <div class="tree-node" data-testid="decoded-token">
        <div class="tree-row toggle" onClick={() => setOpen(!open)}>
          <span class="caret">{open ? "▾" : "▸"}</span>
          {label}
          <span class="v string">{JSON.stringify(value.length > 48 ? value.slice(0, 48) + "…" : value)}</span>{" "}
          <span class="badge info">{token.kind}</span>
          {token.times.expires && <span class={expired ? "v marker removed" : "v preview"}> {expired ? "expired" : "expires"} {token.times.expires}</span>}{" "}
          <CopyButton text={value} label="Copy token" />
        </div>
        {open && (
          <div class="tree-children">
            {token.header && <ValueTree name="header" value={token.header} depth={depth + 1} openDepth={depth + 2} />}
            <ValueTree name="payload" value={token.payload} depth={depth + 1} openDepth={depth + 2} />
            {token.times.issued && <ValueTree name="issued (iat)" value={token.times.issued} depth={depth + 1} />}
            {token.times.notBefore && <ValueTree name="not before (nbf)" value={token.times.notBefore} depth={depth + 1} />}
            {token.times.expires && <ValueTree name="expires (exp)" value={token.times.expires} depth={depth + 1} />}
            {token.signature !== undefined && <ValueTree name="signature" value={token.signature || "(none)"} depth={depth + 1} />}
          </div>
        )}
      </div>
    );
  }
  if (value === null || typeof value !== "object") {
    const cls = value === null ? "null" : typeof value;
    return (
      <div class="tree-row">
        {label}
        <span class={`v ${cls}`}>{value === null ? "null" : typeof value === "string" ? JSON.stringify(value) : String(value)}</span>
      </div>
    );
  }
  if (isMarker(value)) {
    if (value.$t === "fn" && typeof value.src === "string" && value.src.length > 0) {
      return (
        <div class="tree-node">
          <div class="tree-row toggle" onClick={() => setOpen(!open)}>
            <span class="caret">{open ? "▾" : "▸"}</span>
            {label}
            <span class="v fn">{markerText(value)}</span>
          </div>
          {open && (
            <div class="tree-children">
              <CodeBlock code={value.src} pretty />
            </div>
          )}
        </div>
      );
    }
    return (
      <div class="tree-row">
        {label}
        <span class={`v marker ${value.$t}`}>{markerText(value)}</span>
      </div>
    );
  }
  const entries: [string, Serialized][] = Array.isArray(value)
    ? value.map((v, i) => [String(i), v])
    : Object.entries(value);
  if (entries.length === 0) {
    return (
      <div class="tree-row">
        {label}
        <span class="v">{Array.isArray(value) ? "[]" : "{}"}</span>
      </div>
    );
  }
  return (
    <div class="tree-node">
      <div class="tree-row toggle" onClick={() => setOpen(!open)}>
        <span class="caret">{open ? "▾" : "▸"}</span>
        {label}
        <span class="v preview">{preview(value)}</span>
      </div>
      {open && (
        <div class="tree-children">
          {entries.map(([k, v]) => (
            <ValueTree key={k} name={k} value={v} depth={depth + 1} openDepth={openDepth} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Scrolls its element into view when `active` becomes true. */
export function useFocus(active: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active && ref.current) ref.current.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [active]);
  return ref;
}

export function shortScript(url: string): string {
  try {
    const u = new URL(url);
    const file = u.pathname.split("/").filter(Boolean).pop() || u.hostname;
    return file + (u.hash ? u.hash : "");
  } catch {
    return url;
  }
}

export function ms(n: number | undefined): string {
  if (n === undefined) return "";
  if (n >= 1000) return `${(n / 1000).toFixed(2)} s`;
  return `${Math.round(n * 10) / 10} ms`;
}
