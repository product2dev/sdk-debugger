/**
 * A "site" is a scheme plus hostname (no port), e.g. `https://shop.example.com`. Instrumentation is
 * enabled per site, and the host permission requested for it is `<site>/*`.
 */
export function siteKey(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.protocol}//${u.hostname}`;
  } catch {
    return null;
  }
}

export function originPattern(site: string): string {
  return `${site}/*`;
}

/** How code refers to a global: `window.paypal`, or `window["cart-paypal"]` when the name is not an identifier. */
export function globalRef(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? `window.${name}` : `window[${JSON.stringify(name)}]`;
}
