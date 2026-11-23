/**
 * What may be kept of a URL from PayPal's checkout window: the host and a cleaned path. The query
 * string and fragment carry tokens and are never kept.
 */

export const PAYPAL_WINDOW_ORIGINS = ["https://*.paypal.com/*"];

export interface PayPalLocation {
  host: string;
  path: string;
  /** Decoded `code` of PayPal's generic error page (e.g. `DEFAULT`). */
  errorCode?: string;
}

export function describePayPalUrl(raw: string): PayPalLocation | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !/(^|\.)paypal\.com$/i.test(url.hostname)) return null;
  // Path segments that look like identifiers (tokens, order IDs) are replaced.
  const path =
    url.pathname
      .split("/")
      .map((segment) => (segment.length >= 12 && /\d/.test(segment) && /^[\w~.-]+$/.test(segment) ? ":id" : segment))
      .join("/")
      .slice(0, 200) || "/";
  const out: PayPalLocation = { host: url.hostname.toLowerCase(), path };
  if (/error/i.test(path)) {
    const code = url.searchParams.get("code");
    if (code && code.length <= 64) {
      let decoded = code;
      try {
        decoded = atob(code);
      } catch {
        /* not base64 */
      }
      if (/^[A-Z0-9_]{2,40}$/.test(decoded)) out.errorCode = decoded;
    }
  }
  return out;
}
