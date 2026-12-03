import type { Serialized } from "../shared/events";
import { redactBody, redactString, redactUrl, redactValue } from "../shared/redact";
import { parseQuery, type Har, type HarCookie, type HarEntry, type HarNameValue } from "./build";

/**
 * Removes secrets and personal data from a HAR before it is saved: cookies, credentials in
 * headers, and tokens / PII in URLs and bodies. Works on logs built by the recorder and on the
 * ones Chrome DevTools returns. Best effort: values are recognised by their name or their shape.
 */

const REDACTED = "[redacted]";
const SENSITIVE_NAME_RE =
  /(authorization|cookie|token|secret|password|passwd|api[-_]?key|signature|session|csrf|xsrf|assertion|credential|auth)/i;
const URL_HEADER_RE = /^(referer|location|origin|content-location)$/i;

function redactCookieHeader(value: string): string {
  return value
    .split(";")
    .map((part) => {
      const eq = part.indexOf("=");
      return eq < 0 ? part : `${part.slice(0, eq)}=${REDACTED}`;
    })
    .join(";");
}

function redactSetCookie(value: string): string {
  const [first, ...attrs] = value.split(";");
  const eq = first.indexOf("=");
  return [eq < 0 ? first : `${first.slice(0, eq)}=${REDACTED}`, ...attrs].join(";");
}

function redactHeaders(headers: HarNameValue[] | undefined): HarNameValue[] {
  return (headers ?? []).map((h) => {
    const name = h.name.toLowerCase();
    let value: string;
    if (name === "cookie") value = redactCookieHeader(h.value);
    else if (name === "set-cookie") value = redactSetCookie(h.value);
    else if (SENSITIVE_NAME_RE.test(name)) value = h.value ? REDACTED : h.value;
    else if (URL_HEADER_RE.test(name)) value = redactUrl(h.value);
    else value = redactString(h.value);
    return { ...h, value };
  });
}

function redactCookies<C extends HarCookie>(cookies: C[] | undefined): C[] {
  return (cookies ?? []).map((c) => ({ ...c, value: c.value ? REDACTED : c.value }));
}

const SENSITIVE_PARAM_RE = /(email|name|phone|address)/i;

function redactParams(params: HarNameValue[]): HarNameValue[] {
  return params.map((p) => {
    const sensitive = SENSITIVE_NAME_RE.test(p.name) || SENSITIVE_PARAM_RE.test(p.name);
    return { ...p, value: sensitive && p.value ? REDACTED : redactString(p.value) };
  });
}

function redactText(text: string, mimeType: string): string {
  if (/json/i.test(mimeType) || /^\s*[{[]/.test(text)) {
    try {
      return JSON.stringify(redactValue(JSON.parse(text) as Serialized));
    } catch {
      /* not JSON after all */
    }
  }
  if (/x-www-form-urlencoded/i.test(mimeType)) return redactBody(text) ?? "";
  return redactString(text);
}

function redactEntry(entry: HarEntry): HarEntry {
  const url = redactUrl(entry.request.url);
  const request: HarEntry["request"] = {
    ...entry.request,
    url,
    headers: redactHeaders(entry.request.headers),
    cookies: redactCookies(entry.request.cookies),
    queryString: parseQuery(url),
  };
  if (entry.request.postData) {
    const post = entry.request.postData;
    request.postData = { ...post, text: redactText(post.text ?? "", post.mimeType ?? "") };
    if (post.params) request.postData.params = redactParams(post.params);
  }

  const content = { ...entry.response.content };
  if (content.text !== undefined) {
    if (content.encoding === "base64") {
      delete content.text;
      delete content.encoding;
      content.comment = "Response body left out: not text.";
    } else {
      content.text = redactText(content.text, content.mimeType ?? "");
    }
  }
  const response: HarEntry["response"] = {
    ...entry.response,
    headers: redactHeaders(entry.response.headers),
    cookies: redactCookies(entry.response.cookies),
    redirectURL: redactUrl(entry.response.redirectURL ?? ""),
    content,
  };
  return { ...entry, request, response };
}

export const REDACTION_NOTE =
  "Cookies, credentials, tokens and personal details were removed from this file before it was saved.";

export function redactHar(har: Har): Har {
  return {
    log: {
      ...har.log,
      pages: (har.log.pages ?? []).map((p) => ({ ...p, title: redactUrl(p.title ?? "") })),
      entries: (har.log.entries ?? []).map(redactEntry),
      comment: [har.log.comment, REDACTION_NOTE].filter(Boolean).join(" "),
    },
  };
}
