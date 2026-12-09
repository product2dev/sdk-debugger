import { describe, expect, it } from "vitest";
import { inflateRawSync } from "node:zlib";
import { zip } from "../../src/bundle/zip";
import { buildBundleFiles, bundleFilename, type BundleInput, type BundlePage } from "../../src/bundle/build";
import { linkHarToCallbacks } from "../../src/har/link";
import { redactHar } from "../../src/har/redact";
import type { Har, HarEntry } from "../../src/har/build";
import { buildModel } from "../../src/analysis/model";
import { runLint } from "../../src/analysis/lint";
import { redactEvents } from "../../src/shared/redact";
import type { StoredEvent } from "../../src/shared/events";
import { Log, healthyLog } from "./helpers";

/** Reads a .zip back the way an unzip tool does: from the directory at its end. */
async function unzip(blob: Blob): Promise<Record<string, string>> {
  const bytes = Buffer.from(await blob.arrayBuffer());
  const end = bytes.length - 22;
  expect(bytes.readUInt32LE(end)).toBe(0x06054b50);
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    expect(bytes.readUInt32LE(at)).toBe(0x02014b50);
    const crc = bytes.readUInt32LE(at + 16);
    const packedSize = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const offset = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    // The local header repeats the sizes and the name.
    expect(bytes.readUInt32LE(offset)).toBe(0x04034b50);
    expect(bytes.readUInt32LE(offset + 14)).toBe(crc);
    expect(bytes.readUInt32LE(offset + 18)).toBe(packedSize);
    const dataStart = offset + 30 + bytes.readUInt16LE(offset + 26) + bytes.readUInt16LE(offset + 28);
    const data = inflateRawSync(bytes.subarray(dataStart, dataStart + packedSize));
    expect(data.length).toBe(size);
    out[name] = data.toString("utf8");
    at += 46 + nameLength;
  }
  return out;
}

/** CRC-32 as zlib computes it, to check the one the zip writer stores. */
function crcOf(blob: Buffer, name: string): number {
  const end = blob.length - 22;
  let at = blob.readUInt32LE(end + 16);
  for (;;) {
    const nameLength = blob.readUInt16LE(at + 28);
    if (blob.subarray(at + 46, at + 46 + nameLength).toString("utf8") === name) return blob.readUInt32LE(at + 16);
    at += 46 + nameLength;
  }
}

describe("zip", () => {
  it("writes files that read back unchanged, whole or in pieces", async () => {
    const big = "x".repeat(300_000) + "é✓";
    const blob = await zip(
      [
        { name: "manifest.json", text: '{"a":1}' },
        { name: "network.har", text: ["{", big, "}"] },
        { name: "empty.txt", text: "" },
        { name: "näme.md", text: "# héllo ✓" },
      ],
      new Date(2026, 0, 2, 3, 4, 6),
    );
    expect(blob.type).toBe("application/zip");
    const files = await unzip(blob);
    expect(Object.keys(files)).toEqual(["manifest.json", "network.har", "empty.txt", "näme.md"]);
    expect(files["manifest.json"]).toBe('{"a":1}');
    expect(files["network.har"]).toBe(`{${big}}`);
    expect(files["empty.txt"]).toBe("");
    expect(files["näme.md"]).toBe("# héllo ✓");
    // Compressed, and with the checksum unzip tools verify.
    expect(blob.size).toBeLessThan(20_000);
    const { crc32 } = await import("node:zlib");
    expect(crcOf(Buffer.from(await blob.arrayBuffer()), "näme.md")).toBe(crc32(Buffer.from("# héllo ✓")));
  });
});

function entry(method: string, url: string, startedAt: number): HarEntry {
  return {
    startedDateTime: new Date(startedAt).toISOString(),
    time: 10,
    request: { method, url, httpVersion: "HTTP/2", cookies: [], headers: [], queryString: [], headersSize: -1, bodySize: 0 },
    response: { status: 200, statusText: "OK", httpVersion: "HTTP/2", cookies: [], headers: [], content: { size: 0, mimeType: "application/json" }, redirectURL: "", headersSize: -1, bodySize: -1 },
    cache: {},
    timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 10, receive: 0 },
  };
}

const harOf = (entries: HarEntry[]): Har => ({ log: { version: "1.2", creator: { name: "test", version: "0" }, pages: [], entries } });

/** A checkout where createOrder posts to the server twice and onApprove once. */
function checkout(): { log: Log; requests: (StoredEvent & { type: "network" })[] } {
  const { log, buttons } = healthyLog();
  log.callback(buttons, "createOrder", {
    value: "ORDER-1",
    network: [{ url: "https://shop.example.com/api/orders?token=abc" }, { url: "https://shop.example.com/api/orders?token=abc" }],
  });
  log.callback(buttons, "onApprove", { network: [{ url: "https://shop.example.com/api/capture" }] });
  const requests = log.events.filter((e): e is StoredEvent & { type: "network" } => e.type === "network" && e.phase === "start");
  return { log, requests };
}

describe("linkHarToCallbacks", () => {
  it("marks the requests a callback made, pairing by method, URL and time", () => {
    const { log, requests } = checkout();
    const [first, second, capture] = requests;
    const har = harOf([
      entry("GET", "https://shop.example.com/api/orders?token=abc", first.t),
      entry("POST", "https://shop.example.com/api/orders?token=abc", second.t + 3),
      entry("POST", "https://shop.example.com/api/orders?token=abc", first.t + 2),
      entry("POST", "https://shop.example.com/api/capture#done", capture.t + 40),
      entry("POST", "https://shop.example.com/api/capture", capture.t + 60_000),
      entry("POST", "https://www.paypal.com/xoplatform/logger/api/logger", first.t),
    ]);

    expect(linkHarToCallbacks(har, [log.events])).toBe(3);
    const links = har.log.entries.map((e) => e._paypalInspector);
    expect(links[0]).toBeUndefined();
    expect(links[1]).toMatchObject({ callback: "createOrder", invocationId: second.invocationId, page: 1, attribution: "sync" });
    expect(links[2]).toMatchObject({ callback: "createOrder", component: `0:${first.componentId}` });
    expect(links[3]).toMatchObject({ callback: "onApprove" });
    expect(links[4]).toBeUndefined();
    expect(links[5]).toBeUndefined();

    // The mark survives redaction, and linking again does not double up.
    expect(redactHar(har).log.entries[3]._paypalInspector).toMatchObject({ callback: "onApprove" });
    expect(linkHarToCallbacks(har, [log.events])).toBe(3);
  });

  it("says which page of the recording a request belongs to", () => {
    const { log, requests } = checkout();
    const har = harOf([entry("POST", "https://shop.example.com/api/capture", requests[2].t)]);
    expect(linkHarToCallbacks(har, [[], log.events])).toBe(1);
    expect(har.log.entries[0]._paypalInspector?.page).toBe(2);
  });
});

function page(log: Log, redact = true): BundlePage {
  const events = redact ? redactEvents(log.events) : log.events;
  const model = buildModel(events, log.pageUrl);
  return {
    url: log.pageUrl,
    events,
    input: { model, issues: runLint(model), findings: [], redacted: redact, generatedAt: "2026-01-02T03:04:05.000Z" },
  };
}

const base = (over: Partial<BundleInput>): BundleInput => ({
  pages: [],
  redacted: true,
  generatedAt: "2026-01-02T03:04:05.000Z",
  extension: { name: "PayPal Integration Inspector", version: "0.1.0" },
  userAgent: "Chrome/140",
  ...over,
});

describe("buildBundleFiles", () => {
  it("holds a manifest, the report, the capture with its events, and the network log", () => {
    const { log } = checkout();
    const files = buildBundleFiles(
      base({
        pages: [page(log)],
        network: { source: "recording", text: ['{"log":', "{}}"], requests: 12, linked: 3 },
        recording: { startedAt: Date.UTC(2026, 0, 2, 3, 0, 0), ended: "stopped" },
      }),
    );
    expect(files.map((f) => f.name)).toEqual(["manifest.json", "report.md", "capture.json", "network.har"]);

    const manifest = JSON.parse(files[0].text as string);
    expect(manifest).toMatchObject({
      tool: "PayPal Integration Inspector",
      extensionVersion: "0.1.0",
      bundleFormat: 1,
      browser: "Chrome/140",
      redacted: true,
      page: "https://shop.example.com/checkout",
      recording: { startedAt: "2026-01-02T03:00:00.000Z", ended: "stopped" },
      network: { source: "recording", requests: 12, linkedToCallbacks: 3, responseBodies: true },
    });
    expect(manifest.pages).toEqual([expect.objectContaining({ index: 1, paypalDetected: true, events: log.events.length })]);
    expect(manifest.files.map((f: { name: string }) => f.name)).toEqual(["report.md", "capture.json", "network.har"]);
    expect(manifest.notes.join(" ")).toContain("best effort");

    expect(files[1].text).toContain("# PayPal integration report");
    const capture = JSON.parse(files[2].text as string);
    expect(capture.pages).toHaveLength(1);
    expect(capture.pages[0].report.components[0].invocations.map((i: { name: string }) => i.name)).toEqual(["createOrder", "onApprove"]);
    expect(capture.pages[0].events).toHaveLength(log.events.length);
    // Redacted like every other export: the token in the callback's request URL is gone.
    expect(files[2].text).not.toContain("token=abc");
    expect(files[3].text).toEqual(['{"log":', "{}}"]);
  });

  it("reports each page of a recording, and says so when a page had no PayPal SDK", () => {
    const cart = new Log("https://shop.example.com/cart");
    cart.raw({ type: "framework-evidence", framework: { name: "React" } } as never);
    const { log } = checkout();
    const thanks = new Log("https://shop.example.com/thanks");
    thanks.raw({ type: "note", level: "info", message: "loaded" });

    const files = buildBundleFiles(base({ pages: [page(cart), page(log), page(thanks)] }));
    const report = files.find((f) => f.name === "report.md")!.text as string;
    expect(report).toContain("1. https://shop.example.com/cart — no PayPal SDK seen");
    expect(report).toContain("2. https://shop.example.com/checkout\n");
    expect(report).toContain("_Page 2 of 3_");
    expect(report.match(/# PayPal integration report/g)).toHaveLength(1);
    const manifest = JSON.parse(files[0].text as string);
    expect(manifest.pages.map((p: { paypalDetected: boolean }) => p.paypalDetected)).toEqual([false, true, false]);
    expect(manifest.notes.join(" ")).toContain("No network log");
    expect(JSON.parse(files.find((f) => f.name === "capture.json")!.text as string).pages).toHaveLength(3);
  });

  it("is still a bundle when the inspector was not running, and warns when it is not redacted", () => {
    const files = buildBundleFiles(base({ redacted: false, network: { source: "devtools", text: "{}", requests: 1, linked: 0 } }));
    expect(files.map((f) => f.name)).toEqual(["manifest.json", "network.har"]);
    const manifest = JSON.parse(files[0].text as string);
    expect(manifest.notes.join(" ")).toContain("network log only");
    expect(manifest.notes.join(" ")).toContain("no response bodies");
    expect(manifest.notes.join(" ")).toContain("NOT REDACTED");
    expect(manifest.network.responseBodies).toBe(false);
  });

  it("names the file after the site and the time", () => {
    expect(bundleFilename("https://www.shop.example/checkout?x=1", new Date(2026, 0, 2, 3, 4, 5))).toBe("paypal-debug-www.shop.example-20260102-030405.zip");
    expect(bundleFilename(undefined, new Date(2026, 0, 2, 3, 4, 5))).toBe("paypal-debug-page-20260102-030405.zip");
  });
});
