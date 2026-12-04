// Builds the extension into dist/ (or dist-e2e/ with --e2e).
import { build } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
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
  // Likewise the optional permission behind "Record & download network log".
  manifest.permissions = [...manifest.permissions, "debugger"];
  manifest.optional_permissions = manifest.optional_permissions.filter((p) => p !== "debugger");
  manifest.host_permissions = ["http://localhost/*", "http://127.0.0.1/*", "https://*.paypal.com/*"];
}
await writeFile(path.join(outdir, "manifest.json"), JSON.stringify(manifest, null, 2));

// Icons: generated here so the repo carries no binary assets.
function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function icon(size) {
  // Rounded dark-blue square with a lighter magnifier ring: "inspect".
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const r = size * 0.22;
  const cx = size * 0.45;
  const cy = size * 0.45;
  const ringOuter = size * 0.27;
  const ringInner = size * 0.17;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const i = y * (size * 4 + 1) + 1 + x * 4;
      const dx = Math.max(r - x - 0.5, 0, x + 0.5 - (size - r));
      const dy = Math.max(r - y - 0.5, 0, y + 0.5 - (size - r));
      const inside = dx * dx + dy * dy <= r * r;
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const onRing = d <= ringOuter && d >= ringInner;
      const hx = x + 0.5 - cx;
      const hy = y + 0.5 - cy;
      const along = (hx + hy) / Math.SQRT2;
      const across = Math.abs(hx - hy) / Math.SQRT2;
      const onHandle = along > ringOuter * 0.9 && along < size * 0.52 && across < size * 0.06;
      const [R, G, B] = onRing || onHandle ? [255, 196, 57] : [0, 48, 135];
      raw[i] = R;
      raw[i + 1] = G;
      raw[i + 2] = B;
      raw[i + 3] = inside ? 255 : 0;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
for (const size of [16, 32, 48, 128]) {
  await writeFile(path.join(outdir, "icons", `icon${size}.png`), icon(size));
}

console.log(`Built ${path.relative(root, outdir)}/${watch ? " (watch is not supported; re-run to rebuild)" : ""}`);
