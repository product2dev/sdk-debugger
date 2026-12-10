// Renders public/icons/icon{16,32,48,128}.png from public/icons/paypal-mark.svg (Chrome does not
// take an SVG as an extension icon). Run `npm run icons` after changing the SVG, and commit the PNGs.
import { chromium } from "playwright";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public/icons");
const svg = await readFile(path.join(dir, "paypal-mark.svg"), "utf8");

const browser = await chromium.launch();
try {
  for (const size of [16, 32, 48, 128]) {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
    );
    await writeFile(path.join(dir, `icon${size}.png`), await page.screenshot({ omitBackground: true }));
    await page.close();
  }
} finally {
  await browser.close();
}
console.log("Wrote public/icons/icon{16,32,48,128}.png");
