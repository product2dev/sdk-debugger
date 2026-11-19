// Builds test-fixtures/dist: copies each fixture page and minifies its script with terser,
// with an external source map, an inline one, or none (see test-fixtures/fixtures.json).
import { build } from "esbuild";
import { minify } from "terser";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(root, "test-fixtures/src");
const outDir = path.join(root, "test-fixtures/dist");
const fixtures = JSON.parse(await readFile(path.join(root, "test-fixtures/fixtures.json"), "utf8"));

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
await cp(path.join(srcDir, "fixture.css"), path.join(outDir, "fixture.css"));

for (const [name, config] of Object.entries(fixtures)) {
  const dir = path.join(outDir, name);
  await mkdir(dir, { recursive: true });
  await cp(path.join(srcDir, name, "index.html"), path.join(dir, "index.html"));

  if (!config.entry) {
    console.log(`${name.padEnd(26)} (page only)`);
    continue;
  }
  const entry = path.join(srcDir, name, config.entry);
  let code;
  let inputMap;
  let sourceName = `src/${name}/${config.entry}`;

  if (config.bundle) {
    // Bundle first (as a merchant's build would), then minify the bundle.
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: "iife",
      outfile: path.join(dir, "app.js"),
      sourcemap: "external",
      sourcesContent: true,
      jsx: "automatic",
      jsxImportSource: "react",
      // The fixture is a React app; do not inherit the extension's Preact JSX settings.
      tsconfigRaw: {},
      define: { "process.env.NODE_ENV": '"production"' },
      logLevel: "silent",
    });
    code = result.outputFiles.find((f) => f.path.endsWith(".js")).text;
    inputMap = JSON.parse(result.outputFiles.find((f) => f.path.endsWith(".map")).text);
    sourceName = "app.js";
  } else {
    code = await readFile(entry, "utf8");
  }

  const wantsMap = config.sourceMap !== "none";
  const result = await minify(
    { [sourceName]: code },
    {
      compress: { toplevel: true, passes: 2 },
      mangle: { toplevel: true },
      format: { comments: false },
      sourceMap: wantsMap
        ? {
            content: inputMap,
            includeSources: true,
            filename: "app.min.js",
            url: config.sourceMap === "inline" ? "inline" : "app.min.js.map",
          }
        : false,
    },
  );
  await writeFile(path.join(dir, "app.min.js"), result.code);
  if (config.sourceMap === "external") await writeFile(path.join(dir, "app.min.js.map"), result.map);
  console.log(`${name.padEnd(26)} ${String(result.code.length).padStart(7)} bytes  source map: ${config.sourceMap}`);
}
