/**
 * Turns Chrome DevTools Protocol network events into a HAR 1.2 log. Pure (no chrome.* calls), so it
 * can be unit-tested: the recorder in the service worker feeds it events and bodies.
 */

export interface HarNameValue {
  name: string;
  value: string;
}

export interface HarCookie {
  name: string;
  value: string;
  path?: string;
  domain?: string;
  expires?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

export interface HarPostData {
  mimeType: string;
  text: string;
  params?: HarNameValue[];
}

export interface HarContent {
  size: number;
  mimeType: string;
  text?: string;
  encoding?: string;
  comment?: string;
}

export interface HarEntry {
  pageref?: string;
  startedDateTime: string;
  time: number;
  request: {
    method: string;
    url: string;
    httpVersion: string;
    cookies: HarCookie[];
    headers: HarNameValue[];
    queryString: HarNameValue[];
    postData?: HarPostData;
    headersSize: number;
    bodySize: number;
  };
  response: {
    status: number;
    statusText: string;
    httpVersion: string;
    cookies: HarCookie[];
    headers: HarNameValue[];
    content: HarContent;
    redirectURL: string;
    headersSize: number;
    bodySize: number;
    _transferSize?: number;
    _error?: string;
  };
  cache: Record<string, never>;
  timings: { blocked: number; dns: number; connect: number; ssl: number; send: number; wait: number; receive: number };
  serverIPAddress?: string;
  _resourceType?: string;
  _fromCache?: boolean;
  /** Set when the page made this request from inside a PayPal callback (see har/link.ts). */
  _paypalInspector?: HarCallbackLink;
}

export interface HarCallbackLink {
  /** The callback the request was made in, e.g. `createOrder`. */
  callback: string;
  /** `sync` is certain; `pending` and `adopted` are likely (see NetworkEvent). */
  attribution: "sync" | "pending" | "adopted";
  /** Which page of the recording, counted from 1: `pages[page - 1]` in the bundle's capture.json. */
  page: number;
  /** The component's `id` in that page's capture. */
  component?: string;
  invocationId?: number;
}

export interface HarPage {
  id: string;
  startedDateTime: string;
  title: string;
  pageTimings: { onContentLoad: number; onLoad: number };
}

export interface Har {
  log: {
    version: "1.2";
    creator: { name: string; version: string; comment?: string };
    pages: HarPage[];
    entries: HarEntry[];
    comment?: string;
  };
}

type CdpHeaders = Record<string, string>;

interface CdpTiming {
  requestTime: number;
  dnsStart: number;
  dnsEnd: number;
  connectStart: number;
  connectEnd: number;
  sslStart: number;
  sslEnd: number;
  sendStart: number;
  sendEnd: number;
  receiveHeadersEnd: number;
}

interface CdpResponse {
  url: string;
  status: number;
  statusText: string;
  headers: CdpHeaders;
  mimeType: string;
  protocol?: string;
  remoteIPAddress?: string;
  fromDiskCache?: boolean;
  timing?: CdpTiming;
}

interface Pending {
  tab: string;
  startTs: number;
  wallTime: number;
  method: string;
  url: string;
  headers: CdpHeaders;
  extraRequestHeaders?: CdpHeaders;
  postData?: string;
  response?: CdpResponse;
  extraResponseHeaders?: CdpHeaders;
  resourceType?: string;
  endTs?: number;
  encodedDataLength?: number;
  dataLength: number;
  error?: string;
  body?: string;
  bodyNote?: string;
  redirectURL?: string;
  fromCache?: boolean;
  page?: PendingPage;
  previousHop?: Pending;
}

interface PendingPage {
  id: string;
  tab: string;
  wallTime: number;
  startTs?: number;
  title: string;
  onContentLoad: number;
  onLoad: number;
}

/** Bodies larger than this are left out (with a note), as is everything once the total is reached. */
export const MAX_BODY_CHARS = 5_000_000;
export const MAX_TOTAL_BODY_CHARS = 100_000_000;
export const MAX_ENTRIES = 20_000;

const TEXT_MIME_RE =
  /^(text\/|image\/svg\+xml|application\/(json|javascript|x-javascript|ecmascript|xml|x-www-form-urlencoded|graphql|[\w.-]+\+(json|xml)))/i;

/** Only text responses are kept: images, fonts and media would make the file huge and say little. */
export function isTextMime(mime: string | undefined): boolean {
  return !!mime && TEXT_MIME_RE.test(mime);
}

const round = (n: number): number => Math.max(0, Math.round(n * 1000) / 1000);

function toHeaders(headers: CdpHeaders | undefined): HarNameValue[] {
  const out: HarNameValue[] = [];
  // The protocol joins repeated headers (Set-Cookie above all) with a newline.
  for (const [name, value] of Object.entries(headers ?? {})) {
    for (const v of String(value).split("\n")) out.push({ name, value: v });
  }
  return out;
}

function headerValue(headers: HarNameValue[], name: string): string | undefined {
  return headers.find((h) => h.name.toLowerCase() === name)?.value;
}

export function parseQuery(url: string): HarNameValue[] {
  try {
    return Array.from(new URL(url).searchParams, ([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function requestCookies(headers: HarNameValue[]): HarCookie[] {
  const out: HarCookie[] = [];
  for (const h of headers) {
    if (h.name.toLowerCase() !== "cookie") continue;
    for (const part of h.value.split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      out.push({ name: part.slice(0, eq).trim(), value: part.slice(eq + 1).trim() });
    }
  }
  return out;
}

function responseCookies(headers: HarNameValue[]): HarCookie[] {
  const out: HarCookie[] = [];
  for (const h of headers) {
    if (h.name.toLowerCase() !== "set-cookie") continue;
    const [first, ...attrs] = h.value.split(";");
    const eq = first.indexOf("=");
    if (eq < 0) continue;
    const cookie: HarCookie = { name: first.slice(0, eq).trim(), value: first.slice(eq + 1).trim() };
    for (const attr of attrs) {
      const [rawKey, ...rest] = attr.split("=");
      const key = rawKey.trim().toLowerCase();
      const value = rest.join("=").trim();
      if (key === "path") cookie.path = value;
      else if (key === "domain") cookie.domain = value;
      else if (key === "httponly") cookie.httpOnly = true;
      else if (key === "secure") cookie.secure = true;
      else if (key === "samesite") cookie.sameSite = value;
      else if (key === "expires") {
        const date = new Date(value);
        if (!Number.isNaN(date.getTime())) cookie.expires = date.toISOString();
      }
    }
    out.push(cookie);
  }
  return out;
}

function httpVersion(protocol: string | undefined): string {
  if (!protocol) return "";
  if (protocol === "h2") return "HTTP/2";
  if (protocol === "h3") return "HTTP/3";
  return protocol.toUpperCase();
}

export class HarLog {
  private entries: Pending[] = [];
  private current = new Map<string, Pending>();
  private queuedRequestExtra = new Map<string, CdpHeaders[]>();
  private queuedResponseExtra = new Map<string, CdpHeaders[]>();
  private pages: PendingPage[] = [];
  private currentPage = new Map<string, PendingPage>();
  private mainFrames = new Map<string, string>();
  private bodyChars = 0;
  private dropped = 0;

  get requestCount(): number {
    return this.entries.length;
  }

  /** The top frame of a tab: document requests for it start a new HAR page. */
  markMainFrame(tab: string, frameId: string): void {
    this.mainFrames.set(tab, frameId);
  }

  /** Starts a page for requests made before the tab's first navigation is seen. */
  startPage(tab: string, title: string, wallTimeMs: number): void {
    this.newPage(tab, title, wallTimeMs / 1000, undefined);
  }

  private newPage(tab: string, title: string, wallTime: number, startTs: number | undefined): PendingPage {
    const page: PendingPage = { id: `page_${this.pages.length + 1}`, tab, wallTime, startTs, title, onContentLoad: -1, onLoad: -1 };
    this.pages.push(page);
    this.currentPage.set(tab, page);
    return page;
  }

  /**
   * One protocol event. `tab` identifies the tab and `session` the target inside it ("" for the
   * page itself, otherwise an embedded frame or worker). Request ids are keyed per tab, not per
   * session: the document request of a frame on another site starts in its parent's session and
   * finishes in its own.
   */
  handle(tab: string, session: string, method: string, params: any): void {
    const key = `${tab}:${params?.requestId}`;
    switch (method) {
      case "Network.requestWillBeSent": {
        const previous = this.current.get(key);
        if (previous && params.redirectResponse) {
          previous.response = params.redirectResponse;
          previous.endTs = params.timestamp;
          previous.redirectURL = params.request.url;
          previous.extraResponseHeaders ??= this.queuedResponseExtra.get(key)?.shift();
        }
        if (this.entries.length >= MAX_ENTRIES) {
          this.dropped++;
          this.current.delete(key);
          return;
        }
        const isMainDocument =
          session === "" && params.type === "Document" && params.requestId === params.loaderId && params.frameId === this.mainFrames.get(tab);
        let page = this.currentPage.get(tab);
        if (isMainDocument) {
          if (previous?.page && params.redirectResponse) previous.page.title = params.request.url;
          else page = this.newPage(tab, params.request.url, params.wallTime, params.timestamp);
        }
        const entry: Pending = {
          tab,
          startTs: params.timestamp,
          wallTime: params.wallTime,
          method: params.request.method,
          url: params.request.url + (params.request.urlFragment ?? ""),
          headers: params.request.headers ?? {},
          postData: params.request.postData,
          resourceType: params.type,
          dataLength: 0,
          page,
          previousHop: params.redirectResponse ? previous : undefined,
          extraRequestHeaders: this.queuedRequestExtra.get(key)?.shift(),
        };
        this.entries.push(entry);
        this.current.set(key, entry);
        return;
      }
      case "Network.requestWillBeSentExtraInfo": {
        const entry = this.current.get(key);
        if (entry && !entry.extraRequestHeaders && !entry.response) entry.extraRequestHeaders = params.headers;
        else this.queue(this.queuedRequestExtra, key, params.headers);
        return;
      }
      case "Network.responseReceivedExtraInfo": {
        const entry = this.current.get(key);
        const isRedirect = params.statusCode >= 300 && params.statusCode < 400 && params.statusCode !== 304;
        if (entry && isRedirect && !entry.response && entry.previousHop && !entry.previousHop.extraResponseHeaders) {
          entry.previousHop.extraResponseHeaders = params.headers;
        } else if (entry && !entry.extraResponseHeaders) {
          entry.extraResponseHeaders = params.headers;
        } else {
          this.queue(this.queuedResponseExtra, key, params.headers);
        }
        return;
      }
      case "Network.responseReceived": {
        const entry = this.current.get(key);
        if (!entry) return;
        entry.response = params.response;
        entry.resourceType = params.type ?? entry.resourceType;
        if (params.response.fromDiskCache) entry.fromCache = true;
        return;
      }
      case "Network.requestServedFromCache": {
        const entry = this.current.get(key);
        if (entry) entry.fromCache = true;
        return;
      }
      case "Network.dataReceived": {
        const entry = this.current.get(key);
        if (entry) entry.dataLength += params.dataLength ?? 0;
        return;
      }
      case "Network.loadingFinished": {
        const entry = this.current.get(key);
        if (!entry) return;
        entry.endTs = params.timestamp;
        entry.encodedDataLength = params.encodedDataLength;
        return;
      }
      case "Network.loadingFailed": {
        const entry = this.current.get(key);
        if (!entry) return;
        entry.endTs = params.timestamp;
        entry.error = params.canceled ? "Cancelled" : params.errorText || "Failed";
        return;
      }
      case "Page.frameNavigated":
        if (session === "" && params.frame && !params.frame.parentId) this.mainFrames.set(tab, params.frame.id);
        return;
      case "Page.domContentEventFired":
      case "Page.loadEventFired": {
        const page = this.currentPage.get(tab);
        if (session !== "" || !page || page.startTs === undefined) return;
        const elapsed = round((params.timestamp - page.startTs) * 1000);
        if (method === "Page.loadEventFired") page.onLoad = elapsed;
        else page.onContentLoad = elapsed;
        return;
      }
    }
  }

  private queue(map: Map<string, CdpHeaders[]>, key: string, headers: CdpHeaders): void {
    const list = map.get(key);
    if (list) list.push(headers);
    else map.set(key, [headers]);
  }

  /** True when the finished request has a text response worth fetching the body of. */
  wantsBody(tab: string, requestId: string): boolean {
    const entry = this.current.get(`${tab}:${requestId}`);
    if (!entry?.response || entry.body !== undefined) return false;
    const status = entry.response.status;
    if (status === 204 || status === 304) return false;
    if (!isTextMime(entry.response.mimeType)) return false;
    if (this.bodyChars >= MAX_TOTAL_BODY_CHARS) {
      entry.bodyNote = "Response body left out: the recording reached its size limit.";
      return false;
    }
    return true;
  }

  setBody(tab: string, requestId: string, body: string): void {
    const entry = this.current.get(`${tab}:${requestId}`);
    if (!entry) return;
    if (body.length > MAX_BODY_CHARS) {
      entry.bodyNote = `Response body left out: it is larger than ${MAX_BODY_CHARS / 1_000_000} MB.`;
      return;
    }
    entry.body = body;
    this.bodyChars += body.length;
  }

  setPostData(tab: string, requestId: string, postData: string): void {
    const entry = this.current.get(`${tab}:${requestId}`);
    if (entry && entry.postData === undefined) entry.postData = postData.slice(0, MAX_BODY_CHARS);
  }

  build(creator: { name: string; version: string }): Har {
    const usedPages = new Set(this.entries.map((e) => e.page).filter(Boolean));
    const notes: string[] = [];
    if (this.dropped) notes.push(`${this.dropped} requests were left out because the recording reached ${MAX_ENTRIES} requests.`);
    return {
      log: {
        version: "1.2",
        creator,
        pages: this.pages
          .filter((p) => usedPages.has(p))
          .map((p) => ({
            id: p.id,
            startedDateTime: new Date(p.wallTime * 1000).toISOString(),
            title: p.title,
            pageTimings: { onContentLoad: p.onContentLoad, onLoad: p.onLoad },
          })),
        entries: this.entries.map((e) => this.toEntry(e)),
        ...(notes.length ? { comment: notes.join(" ") } : {}),
      },
    };
  }

  private toEntry(e: Pending): HarEntry {
    const requestHeaders = toHeaders(e.extraRequestHeaders ?? e.headers);
    const responseHeaders = toHeaders(e.extraResponseHeaders ?? e.response?.headers);
    const version = httpVersion(e.response?.protocol);
    const total = e.endTs !== undefined ? (e.endTs - e.startTs) * 1000 : 0;

    const timings = { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: round(total), receive: 0 };
    const t = e.response?.timing;
    if (t) {
      const queued = (t.requestTime - e.startTs) * 1000;
      const firstStart = [t.dnsStart, t.connectStart, t.sendStart].find((v) => v >= 0) ?? 0;
      timings.blocked = round(queued + firstStart);
      timings.dns = t.dnsStart >= 0 ? round(t.dnsEnd - t.dnsStart) : -1;
      timings.connect = t.connectStart >= 0 ? round(t.connectEnd - t.connectStart) : -1;
      timings.ssl = t.sslStart >= 0 ? round(t.sslEnd - t.sslStart) : -1;
      timings.send = round(t.sendEnd - t.sendStart);
      timings.wait = round(t.receiveHeadersEnd - t.sendEnd);
      timings.receive = round(total - (queued + t.receiveHeadersEnd));
    }

    const mimeType = e.response?.mimeType ?? "";
    const content: HarContent = { size: e.body !== undefined ? e.body.length : e.dataLength, mimeType };
    if (e.body !== undefined) content.text = e.body;
    else if (e.bodyNote) content.comment = e.bodyNote;
    else if (e.response && !isTextMime(mimeType) && e.dataLength > 0) content.comment = "Response body left out: not text.";

    const entry: HarEntry = {
      startedDateTime: new Date(e.wallTime * 1000).toISOString(),
      time: round(total),
      request: {
        method: e.method,
        url: e.url,
        httpVersion: version,
        cookies: requestCookies(requestHeaders),
        headers: requestHeaders,
        queryString: parseQuery(e.url),
        headersSize: -1,
        bodySize: e.postData !== undefined ? e.postData.length : 0,
      },
      response: {
        status: e.response?.status ?? 0,
        statusText: e.response?.statusText ?? "",
        httpVersion: version,
        cookies: responseCookies(responseHeaders),
        headers: responseHeaders,
        content,
        redirectURL: e.redirectURL ?? "",
        headersSize: -1,
        bodySize: -1,
      },
      cache: {},
      timings,
    };
    if (e.page) entry.pageref = e.page.id;
    if (e.postData !== undefined) {
      const postMime = headerValue(requestHeaders, "content-type") ?? "";
      entry.request.postData = { mimeType: postMime, text: e.postData };
      if (/x-www-form-urlencoded/i.test(postMime)) {
        entry.request.postData.params = Array.from(new URLSearchParams(e.postData), ([name, value]) => ({ name, value }));
      }
    }
    if (e.encodedDataLength !== undefined) entry.response._transferSize = e.encodedDataLength;
    if (e.error) entry.response._error = e.error;
    else if (!e.response) entry.response._error = "No response was received before the recording stopped.";
    if (e.response?.remoteIPAddress) entry.serverIPAddress = e.response.remoteIPAddress;
    if (e.resourceType) entry._resourceType = e.resourceType.toLowerCase();
    if (e.fromCache) entry._fromCache = true;
    return entry;
  }
}

/** `network-log-example.com-20260102-030405.har` */
export function harFilename(pageUrl: string | undefined, when: Date): string {
  let host = "page";
  try {
    host = new URL(pageUrl ?? "").hostname || host;
  } catch {
    /* keep default */
  }
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${when.getFullYear()}${p(when.getMonth() + 1)}${p(when.getDate())}-${p(when.getHours())}${p(when.getMinutes())}${p(when.getSeconds())}`;
  return `network-log-${host.replace(/[^\w.-]/g, "_")}-${stamp}.har`;
}
