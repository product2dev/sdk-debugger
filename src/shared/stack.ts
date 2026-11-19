import type { Frame } from "./events";

const FRAME_WITH_FN = /^\s*at\s+(?:async\s+)?(.*?)\s+\((.+):(\d+):(\d+)\)\s*$/;
const FRAME_BARE = /^\s*at\s+(?:async\s+)?(.+):(\d+):(\d+)\s*$/;

/** Parses a V8 `Error.stack` string into frames. Lines that are not frames are skipped. */
export function parseStack(stack: string | undefined): Frame[] {
  if (!stack) return [];
  const frames: Frame[] = [];
  for (const line of stack.split("\n")) {
    let m = FRAME_WITH_FN.exec(line);
    if (m) {
      let url = m[2];
      // "eval at foo (url:1:2), <anonymous>:3:4" — keep the outer location.
      const evalMatch = /^eval at .*?\((.+):(\d+):(\d+)\)/.exec(url);
      if (evalMatch) {
        frames.push({ fn: m[1], url: evalMatch[1], line: Number(evalMatch[2]), col: Number(evalMatch[3]) });
        continue;
      }
      frames.push({ fn: cleanFn(m[1]), url, line: Number(m[3]), col: Number(m[4]) });
      continue;
    }
    m = FRAME_BARE.exec(line);
    if (m) frames.push({ url: m[1], line: Number(m[2]), col: Number(m[3]) });
  }
  return frames;
}

function cleanFn(name: string): string | undefined {
  const n = name.replace(/^new\s+/, "").replace(/^Object\./, "");
  return n === "<anonymous>" || n === "" ? undefined : n;
}

/** Frames that belong to the page (not to this extension, not to browser internals). */
export function pageFrames(frames: Frame[]): Frame[] {
  return frames.filter(
    (f) => !f.url.startsWith("chrome-extension://") && !f.url.startsWith("node:") && f.url !== "<anonymous>",
  );
}

export function formatFrame(f: Frame): string {
  return `${f.fn ? f.fn + " " : ""}${f.url}:${f.line}:${f.col}`;
}
