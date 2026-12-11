// Builds the extension into dist/ (or dist-e2e/ with --e2e).
import { build } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const e2e = process.argv.includes("--e2e");
const watch = process.argv.includes("--watch");
const outdir = path.join(root, e2e ? "dist-e2e" : "dist");

await rm(outdir, { recursive: true, force: true });
await mkdir(path.join(outdir, "icons"), { recursive: true });

const common = {
  bundle: true,
  target: "chrome111",
  logLevel: "info",
  legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"' },
};

// Scripts that run inside merchant pages: self-contained IIFEs, kept readable for auditing.
await build({
  ...common,
  entryPoints: { inject: "src/inject/main.ts", relay: "src/content/relay.ts" },
  absWorkingDir: root,
  outdir,
  format: "iife",
  minify: false,
});

// Extension pages and the service worker.
await build({
  ...common,
  entryPoints: {
    background: "src/background/sw.ts",
    devtools: "src/devtools/devtools.ts",
    panel: "src/panel/main.tsx",
    popup: "src/popup/popup.ts",
    // The debug bundle's builder; the popup loads it only when a bundle is saved.
    bundle: "src/bundle/collect.ts",
  },
  absWorkingDir: root,
  outdir,
  format: "esm",
  platform: "browser",
  mainFields: ["browser", "module", "main"],
  jsx: "automatic",
  jsxImportSource: "preact",
  minify: true,
  // source-map's Node-only WebAssembly loader is never used in the browser build.
  external: ["fs", "path", "url"],
});

for (const file of ["devtools.html", "panel.html", "popup.html", "panel.css", "popup.css"]) {
  await cp(path.join(root, "public", file), path.join(outdir, file));
}
await cp(path.join(root, "node_modules/source-map/lib/mappings.wasm"), path.join(outdir, "mappings.wasm"));

const manifest = JSON.parse(await readFile(path.join(root, "public/manifest.json"), "utf8"));
if (e2e) {
  // Playwright cannot click Chrome's permission prompt, so the test build is granted the local
  // fixture hosts up front. Nothing else differs from the real build.
  manifest.name += " (e2e)";
  // paypal.com stands in for the optional "Follow the PayPal window" permission.
  manifest.host_permissions = ["http://localhost/*", "http://127.0.0.1/*", "https://*.paypal.com/*"];
}
await writeFile(path.join(outdir, "manifest.json"), JSON.stringify(manifest, null, 2));

// Icons: the PayPal mark, rendered from public/icons/paypal-mark.svg by `npm run icons`.
for (const size of [16, 32, 48, 128]) {
  await cp(path.join(root, "public/icons", `icon${size}.png`), path.join(outdir, "icons", `icon${size}.png`));
}

console.log(`Built ${path.relative(root, outdir)}/${watch ? " (watch is not supported; re-run to rebuild)" : ""}`);
