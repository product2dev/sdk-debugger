import { SourceMapConsumer, type RawSourceMap } from "source-map";
import type { Frame } from "../shared/events";

/**
 * Source-map support: finds a script's `sourceMappingURL`, loads the map if it is reachable, and
 * maps generated positions (from stack traces or static findings) back to the original source.
 */

export interface OriginalLocation {
  source: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  name?: string;
  /** A few lines of the original file around the location, when the map embeds its sources. */
  snippet?: { startLine: number; lines: string[] };
}

export type Fetcher = (url: string) => Promise<string | null>;

/** In the browser the consumer needs to be told where its WebAssembly file lives. */
export function initSourceMapWasm(wasmUrl: string): void {
  (SourceMapConsumer as any).initialize({ "lib/mappings.wasm": wasmUrl });
}

/** Returns the last `sourceMappingURL` comment in a script, or null. */
export function extractSourceMappingURL(content: string): string | null {
  // The comment is the last thing in the file, but an inline map can make it very long.
  const marker = "sourceMappingURL=";
  const index = content.lastIndexOf(marker);
  if (index < 3) return null;
  const lead = content.slice(Math.max(0, index - 5), index);
  const block = /\/\*[#@]\s?$/.test(lead);
  if (!block && !/\/\/[#@]\s?$/.test(lead)) return null;
  const rest = content.slice(index + marker.length);
  const m = /^[^\s'"]+/.exec(rest);
  if (!m) return null;
  let url = m[0];
  let after = rest.slice(url.length);
  if (block) {
    url = url.replace(/\*\/$/, "");
    after = after.replace(/^\s*\*\//, "");
  }
  // Anything but whitespace after the comment means it was not the trailing one.
  return /^\s*$/.test(after) && url ? url : null;
}

export function resolveMapUrl(scriptUrl: string, mappingUrl: string): string {
  if (/^data:/i.test(mappingUrl)) return mappingUrl;
  try {
    return new URL(mappingUrl, scriptUrl).href;
  } catch {
    return mappingUrl;
  }
}

export function decodeDataUrl(dataUrl: string): string | null {
  const m = /^data:([^,]*),(.*)$/s.exec(dataUrl);
  if (!m) return null;
  try {
    if (/;base64/i.test(m[1])) {
      const binary = atob(m[2]);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new TextDecoder().decode(bytes);
    }
    return decodeURIComponent(m[2]);
  } catch {
    return null;
  }
}

function parseRawMap(text: string): RawSourceMap | null {
  try {
    // Some servers prefix maps with an XSSI guard.
    const json = JSON.parse(text.replace(/^\)\]\}'[^\n]*\n/, ""));
    if (json && (typeof json.mappings === "string" || Array.isArray(json.sections))) return json;
  } catch {
    /* not a source map */
  }
  return null;
}

/** Shortens a source path for display: drops the map's own directory and bundler prefixes. */
function tidySource(source: string, base?: string): string {
  let out = source;
  if (base) {
    const dir = base.slice(0, base.lastIndexOf("/") + 1);
    if (dir && out.startsWith(dir)) out = out.slice(dir.length);
    else {
      // Elsewhere on the same site (e.g. `../../src/app.jsx` in the map): show the path only.
      const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i.exec(base)?.[0];
      if (origin && out.startsWith(origin)) out = out.slice(origin.length);
    }
  }
  return out.replace(/^webpack:\/\/[^/]*\//, "").replace(/^(\.\.?\/)+/, "");
}

export type MapStatus = "mapped" | "no-comment" | "unreachable" | "invalid";

export class SourceMapStore {
  private consumers = new Map<string, SourceMapConsumer | null>();
  private bases = new Map<string, string>();
  private statuses = new Map<string, MapStatus>();
  private loading = new Map<string, Promise<MapStatus>>();

  constructor(private fetcher: Fetcher) {}

  status(scriptUrl: string): MapStatus | undefined {
    return this.statuses.get(scriptUrl);
  }

  /** Loads the source map for a script, if it has one. Safe to call repeatedly. */
  load(scriptUrl: string, content: string): Promise<MapStatus> {
    const existing = this.loading.get(scriptUrl);
    if (existing) return existing;
    const promise = this.loadInner(scriptUrl, content).then((status) => {
      this.statuses.set(scriptUrl, status);
      return status;
    });
    this.loading.set(scriptUrl, promise);
    return promise;
  }

  private async loadInner(scriptUrl: string, content: string): Promise<MapStatus> {
    const mappingUrl = extractSourceMappingURL(content);
    if (!mappingUrl) {
      this.consumers.set(scriptUrl, null);
      return "no-comment";
    }
    const mapUrl = resolveMapUrl(scriptUrl, mappingUrl);
    let text: string | null = null;
    if (/^data:/i.test(mapUrl)) text = decodeDataUrl(mapUrl);
    else {
      try {
        text = await this.fetcher(mapUrl);
      } catch {
        text = null;
      }
    }
    if (text === null) {
      this.consumers.set(scriptUrl, null);
      return "unreachable";
    }
    const raw = parseRawMap(text);
    if (!raw) {
      this.consumers.set(scriptUrl, null);
      return "invalid";
    }
    try {
      // Sources are resolved against the map's URL (or the script's, for an inline map).
      const base = /^data:/i.test(mapUrl) ? scriptUrl : mapUrl;
      const consumer = await new SourceMapConsumer(raw as RawSourceMap, base);
      this.consumers.set(scriptUrl, consumer);
      this.bases.set(scriptUrl, base);
      return "mapped";
    } catch {
      this.consumers.set(scriptUrl, null);
      return "invalid";
    }
  }

  /** Maps a generated position (1-based line and column) to the original source. */
  resolve(scriptUrl: string, line: number, col: number, context = 3): OriginalLocation | null {
    const consumer = this.consumers.get(scriptUrl) ?? this.consumers.get(scriptUrl.split("#")[0]);
    if (!consumer) return null;
    let pos = consumer.originalPositionFor({ line, column: Math.max(0, col - 1) });
    if (pos.source === null || pos.line === null) {
      pos = consumer.originalPositionFor({
        line,
        column: Math.max(0, col - 1),
        bias: SourceMapConsumer.LEAST_UPPER_BOUND,
      });
    }
    if (pos.source === null || pos.line === null) return null;
    const location: OriginalLocation = {
      source: tidySource(pos.source, this.bases.get(scriptUrl) ?? this.bases.get(scriptUrl.split("#")[0])),
      line: pos.line,
      column: (pos.column ?? 0) + 1,
      name: pos.name ?? undefined,
    };
    try {
      const sourceContent = consumer.sourceContentFor(pos.source, true);
      if (sourceContent) {
        const lines = sourceContent.split("\n");
        const startLine = Math.max(1, pos.line - context);
        const endLine = Math.min(lines.length, pos.line + context);
        location.snippet = { startLine, lines: lines.slice(startLine - 1, endLine) };
      }
    } catch {
      /* no embedded sources */
    }
    return location;
  }

  /** The original source text of a range, when the map embeds its sources. */
  originalRange(scriptUrl: string, start: { line: number; col: number }, end: { line: number; col: number }): OriginalLocation | null {
    const from = this.resolve(scriptUrl, start.line, start.col, 0);
    if (!from) return null;
    // The end of a range sits just past its last token; step back so it maps into the same file.
    const to = this.resolve(scriptUrl, end.line, Math.max(1, end.col - 1), 0);
    const consumer = this.consumers.get(scriptUrl) ?? this.consumers.get(scriptUrl.split("#")[0]);
    if (!consumer) return from;
    try {
      const pos = consumer.originalPositionFor({ line: start.line, column: Math.max(0, start.col - 1) });
      const sourceContent = pos.source ? consumer.sourceContentFor(pos.source, true) : null;
      if (sourceContent && to && to.source === from.source && to.line >= from.line && to.line - from.line < 400) {
        const lines = sourceContent.split("\n");
        from.snippet = { startLine: from.line, lines: lines.slice(from.line - 1, to.line) };
      }
    } catch {
      /* ignore */
    }
    return from;
  }

  resolveFrame(frame: Frame): OriginalLocation | null {
    return this.resolve(frame.url, frame.line, frame.col);
  }

  destroy(): void {
    for (const consumer of this.consumers.values()) {
      try {
        consumer?.destroy();
      } catch {
        /* ignore */
      }
    }
    this.consumers.clear();
    this.loading.clear();
    this.statuses.clear();
  }
}
