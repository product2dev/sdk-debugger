import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import hljs from "highlight.js/lib/core";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import type { Serialized } from "../shared/events";
import { isMarker } from "../shared/serialize";
import { prettyPrint } from "../analysis/pretty";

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
  const url = URL.createObjectURL(new Blob([text], { type }));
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
}: {
  code: string;
  lang?: "javascript" | "json" | "text";
  pretty?: boolean;
  startLine?: number;
  highlightLine?: number;
  testId?: string;
}) {
  const [formatted, setFormatted] = useState<string | null>(null);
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
  const html = useMemo(() => {
    if (lang === "text" || text.length > 200_000) return null;
    try {
      return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
    } catch {
      return null;
    }
  }, [text, lang]);

  const lines = startLine !== undefined ? text.split("\n").length : 0;
  return (
    <div class="code" data-testid={testId} data-ready={pretty ? String(formatted !== null) : "true"}>
      <div class="code-actions">
        <CopyButton text={text} />
      </div>
      <pre>
        {startLine !== undefined && (
          <span class="gutter" aria-hidden="true">
            {Array.from({ length: lines }, (_, i) => (
              <span class={startLine + i === highlightLine ? "hit" : ""}>{startLine + i}</span>
            ))}
          </span>
        )}
        {html !== null ? <code class="hljs" dangerouslySetInnerHTML={{ __html: html }} /> : <code>{text}</code>}
      </pre>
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
