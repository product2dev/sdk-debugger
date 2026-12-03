import { describe, expect, it } from "vitest";
import { HarLog, harFilename, isTextMime } from "../../src/har/build";
import { redactHar } from "../../src/har/redact";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
const creator = { name: "test", version: "0" };
const WALL = 1_800_000_000;

/** A page load: the document (after a redirect), an API call from a cross-site frame, and a failure. */
function record(): HarLog {
  const log = new HarLog();
  log.markMainFrame("1", "MAIN");
  log.startPage("1", "https://shop.example/old", WALL * 1000 - 5000);

  log.handle("1", "", "Network.requestWillBeSent", {
    requestId: "DOC", loaderId: "DOC", frameId: "MAIN", type: "Document", timestamp: 100, wallTime: WALL,
    request: { url: "https://shop.example/start?email=jane@example.com", method: "GET", headers: { Accept: "text/html" } },
  });
  log.handle("1", "", "Network.responseReceivedExtraInfo", { requestId: "DOC", statusCode: 302, headers: { location: "/checkout", "set-cookie": "sid=abc123; Path=/; HttpOnly\ntheme=dark" } });
  log.handle("1", "", "Network.requestWillBeSent", {
    requestId: "DOC", loaderId: "DOC", frameId: "MAIN", type: "Document", timestamp: 100.2, wallTime: WALL + 0.2,
    request: { url: "https://shop.example/checkout", method: "GET", headers: {} },
    redirectResponse: { url: "https://shop.example/start", status: 302, statusText: "Found", headers: { location: "/checkout" }, mimeType: "text/html" },
  });
  log.handle("1", "", "Network.requestWillBeSentExtraInfo", { requestId: "DOC", headers: { cookie: "sid=abc123; theme=dark" } });
  log.handle("1", "", "Network.responseReceived", {
    requestId: "DOC", type: "Document",
    response: {
      url: "https://shop.example/checkout", status: 200, statusText: "OK", headers: { "content-type": "text/html" }, mimeType: "text/html", protocol: "h2", remoteIPAddress: "203.0.113.7",
      timing: { requestTime: 100.21, dnsStart: -1, dnsEnd: -1, connectStart: 0, connectEnd: 30, sslStart: 10, sslEnd: 30, sendStart: 30, sendEnd: 31, receiveHeadersEnd: 131 },
    },
  });
  log.handle("1", "", "Network.dataReceived", { requestId: "DOC", dataLength: 20 });
  log.handle("1", "", "Network.loadingFinished", { requestId: "DOC", timestamp: 100.4, encodedDataLength: 420 });
  log.handle("1", "", "Page.domContentEventFired", { timestamp: 100.6 });
  log.handle("1", "", "Page.loadEventFired", { timestamp: 101 });

  // A frame on another site has its own session. Its document request starts in the page's session
  // and finishes in the frame's; it is not a page of its own.
  log.handle("1", "", "Network.requestWillBeSent", {
    requestId: "FRAMEDOC", loaderId: "FRAMEDOC", frameId: "CHILD", type: "Document", timestamp: 101.2, wallTime: WALL + 1.2,
    request: { url: "https://pay.example/frame", method: "GET", headers: {} },
  });
  log.handle("1", "FRAME", "Network.responseReceived", {
    requestId: "FRAMEDOC", type: "Document",
    response: { url: "https://pay.example/frame", status: 200, statusText: "OK", headers: {}, mimeType: "text/html" },
  });
  log.handle("1", "FRAME", "Network.loadingFinished", { requestId: "FRAMEDOC", timestamp: 101.4, encodedDataLength: 50 });

  log.handle("1", "FRAME", "Network.requestWillBeSent", {
    requestId: "API", loaderId: "FRAMEDOC", frameId: "CHILD", type: "Fetch", timestamp: 101.5, wallTime: WALL + 1.5,
    request: { url: "https://api.example/v2/checkout/orders", method: "POST", hasPostData: true, headers: { "Content-Type": "application/json", Authorization: "Bearer A21AAsecretsecretsecretsecret" } },
  });
  log.handle("1", "FRAME", "Network.responseReceived", {
    requestId: "API", type: "Fetch",
    response: { url: "https://api.example/v2/checkout/orders", status: 201, statusText: "Created", headers: { "content-type": "application/json" }, mimeType: "application/json", protocol: "http/1.1" },
  });
  log.handle("1", "FRAME", "Network.loadingFinished", { requestId: "API", timestamp: 101.9, encodedDataLength: 300 });

  log.handle("1", "", "Network.requestWillBeSent", {
    requestId: "IMG", loaderId: "DOC", frameId: "MAIN", type: "Image", timestamp: 102, wallTime: WALL + 2,
    request: { url: "https://cdn.example/logo.png", method: "GET", headers: {} },
  });
  log.handle("1", "", "Network.loadingFailed", { requestId: "IMG", timestamp: 102.1, errorText: "net::ERR_BLOCKED_BY_CLIENT" });
  return log;
}

describe("HAR builder", () => {
  it("builds entries, pages and timings from protocol events", () => {
    const log = record();
    expect(log.wantsBody("1", "DOC")).toBe(true);
    expect(log.wantsBody("1", "FRAMEDOC")).toBe(true);
    expect(log.wantsBody("1", "IMG")).toBe(false);
    log.setBody("1", "DOC", "<html>hello</html>");
    log.setPostData("1", "API", '{"intent":"CAPTURE"}');
    const har = log.build(creator);

    expect(har.log.version).toBe("1.2");
    expect(har.log.entries.map((e) => [e.request.method, e.request.url, e.response.status])).toEqual([
      ["GET", "https://shop.example/start?email=jane@example.com", 302],
      ["GET", "https://shop.example/checkout", 200],
      ["GET", "https://pay.example/frame", 200],
      ["POST", "https://api.example/v2/checkout/orders", 201],
      ["GET", "https://cdn.example/logo.png", 0],
    ]);

    // The page that was open when recording started made no requests, so it is not listed.
    expect(har.log.pages).toEqual([
      { id: "page_2", startedDateTime: new Date(WALL * 1000).toISOString(), title: "https://shop.example/checkout", pageTimings: { onContentLoad: 600, onLoad: 1000 } },
    ]);
    expect(new Set(har.log.entries.map((e) => e.pageref))).toEqual(new Set(["page_2"]));

    const [redirect, doc, , api, img] = har.log.entries;
    expect(redirect.response.redirectURL).toBe("https://shop.example/checkout");
    expect(redirect.time).toBe(200);
    expect(redirect.request.queryString).toEqual([{ name: "email", value: "jane@example.com" }]);
    expect(redirect.response.cookies).toEqual([
      { name: "sid", value: "abc123", path: "/", httpOnly: true },
      { name: "theme", value: "dark" },
    ]);

    expect(doc.request.cookies).toEqual([{ name: "sid", value: "abc123" }, { name: "theme", value: "dark" }]);
    expect(doc.request.httpVersion).toBe("HTTP/2");
    expect(doc.serverIPAddress).toBe("203.0.113.7");
    expect(doc.response.content).toEqual({ size: 18, mimeType: "text/html", text: "<html>hello</html>" });
    expect(doc.response._transferSize).toBe(420);
    expect(doc.time).toBe(200);
    expect(doc.timings).toEqual({ blocked: 10, dns: -1, connect: 30, ssl: 20, send: 1, wait: 100, receive: 59 });
    expect(doc._resourceType).toBe("document");

    expect(api.request.postData).toEqual({ mimeType: "application/json", text: '{"intent":"CAPTURE"}' });
    expect(api.request.bodySize).toBe(20);
    expect(img.response._error).toBe("net::ERR_BLOCKED_BY_CLIENT");
  });

  it("keeps only text bodies", () => {
    expect(isTextMime("application/json")).toBe(true);
    expect(isTextMime("application/vnd.api+json")).toBe(true);
    expect(isTextMime("text/javascript; charset=utf-8")).toBe(true);
    expect(isTextMime("image/png")).toBe(false);
    expect(isTextMime("font/woff2")).toBe(false);
    expect(isTextMime(undefined)).toBe(false);
  });

  it("names the file after the site and the time", () => {
    expect(harFilename("https://shop.example/cart", new Date(2026, 0, 2, 3, 4, 5))).toBe("network-log-shop.example-20260102-030405.har");
    expect(harFilename(undefined, new Date(2026, 0, 2, 3, 4, 5))).toBe("network-log-page-20260102-030405.har");
  });
});

describe("HAR redaction", () => {
  it("removes cookies, credentials, tokens and personal data, and keeps the rest", () => {
    const log = record();
    log.setBody("1", "API", JSON.stringify({ id: "5O190127TN364715T", status: "CREATED", payer: { email_address: "jane@example.com" }, access_token: JWT }));
    log.setPostData("1", "API", JSON.stringify({ intent: "CAPTURE", clientToken: JWT }));
    const raw = log.build(creator);
    const har = redactHar(raw);
    const text = JSON.stringify(har);

    expect(text).not.toMatch(/abc123|jane@example\.com|A21AAsecret|eyJhbGci/);
    const [redirect, doc, , api] = har.log.entries;
    expect(redirect.request.url).toBe("https://shop.example/start?email=[redacted]");
    expect(redirect.response.headers).toContainEqual({ name: "set-cookie", value: "sid=[redacted]; Path=/; HttpOnly" });
    expect(redirect.response.cookies[0]).toEqual({ name: "sid", value: "[redacted]", path: "/", httpOnly: true });
    expect(doc.request.headers).toContainEqual({ name: "cookie", value: "sid=[redacted]; theme=[redacted]" });
    expect(api.request.headers).toContainEqual({ name: "Authorization", value: "[redacted]" });
    expect(JSON.parse(api.request.postData!.text).intent).toBe("CAPTURE");
    expect(JSON.parse(api.response.content.text!)).toMatchObject({ id: "5O190127TN364715T", status: "CREATED" });
    expect(har.log.comment).toMatch(/removed/);

    // The original is left as it was.
    expect(JSON.stringify(raw)).toContain("abc123");
  });

  it("redacts form posts and drops binary bodies from logs made by DevTools", () => {
    const har = redactHar({
      log: {
        version: "1.2",
        creator,
        pages: [],
        entries: [
          {
            startedDateTime: "2026-01-01T00:00:00.000Z",
            time: 1,
            request: {
              method: "POST", url: "https://www.paypal.com/signin", httpVersion: "HTTP/2", cookies: [], headers: [], queryString: [], headersSize: -1, bodySize: 30,
              postData: { mimeType: "application/x-www-form-urlencoded", text: "login_email=jane%40example.com&login_password=hunter2&locale=en_US", params: [{ name: "login_password", value: "hunter2" }, { name: "locale", value: "en_US" }] },
            },
            response: { status: 200, statusText: "", httpVersion: "HTTP/2", cookies: [], headers: [], content: { size: 4, mimeType: "image/png", text: "iVBORw==", encoding: "base64" }, redirectURL: "", headersSize: -1, bodySize: -1 },
            cache: {},
            timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 1, receive: 0 },
          },
        ],
      },
    });
    const entry = har.log.entries[0];
    expect(entry.request.postData!.text).not.toMatch(/hunter2|jane/);
    expect(entry.request.postData!.text).toContain("locale=en_US");
    expect(entry.request.postData!.params).toEqual([{ name: "login_password", value: "[redacted]" }, { name: "locale", value: "en_US" }]);
    expect(entry.response.content.text).toBeUndefined();
  });
});
