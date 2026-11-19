import * as prettier from "prettier/standalone";
import * as babelPlugin from "prettier/plugins/babel";
import * as estreePlugin from "prettier/plugins/estree";

const cache = new Map<string, Promise<string>>();

async function format(code: string): Promise<string> {
  return prettier.format(code, {
    parser: "babel",
    plugins: [babelPlugin as any, estreePlugin as any],
    printWidth: 100,
    semi: true,
    singleQuote: false,
  });
}

function dedent(text: string, by: number): string {
  const pad = " ".repeat(by);
  return text
    .split("\n")
    .map((line) => (line.startsWith(pad) ? line.slice(by) : line))
    .join("\n");
}

/**
 * Pretty-prints a fragment of JavaScript: a whole statement, a function expression, an arrow
 * function, an object-literal member (`createOrder(data) {…}`) — whatever `toString()` or the static
 * extractor produced. Falls back to the input when nothing parses.
 */
export function prettyPrint(code: string): Promise<string> {
  const cached = cache.get(code);
  if (cached) return cached;
  const promise = (async () => {
    const source = code.trim().replace(/;+\s*$/, "");
    // 1. As written (statements, declarations, arrow functions).
    try {
      return (await format(source)).trimEnd();
    } catch {
      /* try as an expression */
    }
    // 2. As an expression: anonymous `function () {}`, object literals, calls.
    try {
      const out = (await format(`(${source})`)).trimEnd();
      return out.replace(/^\(/, "").replace(/\);?$/, "");
    } catch {
      /* try as an object member */
    }
    // 3. As a member of an object literal: `createOrder(data) {…}`, `async onApprove() {…}`, `key: value`.
    try {
      const out = (await format(`({${source}})`)).trimEnd();
      const lines = out.split("\n");
      if (lines.length >= 3) return dedent(lines.slice(1, -1).join("\n"), 2).replace(/,\s*$/, "");
      return out;
    } catch {
      return code;
    }
  })();
  cache.set(code, promise);
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return promise;
}
