import { globalRef } from "../../shared/site";
import type { ComponentModel, Model } from "../../analysis/model";
import type { Summary } from "../types";
import { allNetwork, renders, sdkLoader } from "../../analysis/model";
import { getPath } from "../../shared/serialize";
import { SANDBOX_CLIENT_IDS } from "./sdk-url";

function unique<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Path of a merchant endpoint, with order IDs replaced so repeated calls read as one endpoint. */
function endpointPath(url: string, ids: string[]): string {
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    /* keep as is */
  }
  for (const id of ids) if (id.length >= 6) path = path.split(id).join("{orderID}");
  return path;
}

function orderIds(components: ComponentModel[]): string[] {
  const ids = new Set<string>();
  for (const c of components) {
    for (const inv of c.invocations) {
      if (typeof inv.value === "string") ids.add(inv.value);
      const fromPromise = getPath(inv.value, ["orderId"]);
      if (typeof fromPromise === "string") ids.add(fromPromise);
      for (const key of ["orderID", "orderId"]) {
        const fromArgs = inv.args[0] !== undefined ? getPath(inv.args[0], [key]) : undefined;
        if (typeof fromArgs === "string") ids.add(fromArgs);
      }
    }
  }
  return [...ids];
}

function describeOrderFlow(buttons: ComponentModel[]): { points: string[]; next: string[] } {
  const out: string[] = [];
  const next: string[] = [];
  const all = buttons.flatMap((c) => c.invocations.map((inv) => ({ c, inv })));
  const create = all.filter((x) => /^(createOrder|createSubscription|createVaultSetupToken|start\(\) order promise)$/.test(x.inv.name));
  const approve = all.filter((x) => x.inv.name === "onApprove");
  const sourceHas = (name: string, re: RegExp) => buttons.some((c) => c.callbacks.some((cb) => cb.name === name && re.test(cb.source)));
  const ids = orderIds(buttons);
  // v6: the request behind the order promise starts just before session.start().
  const adopted = buttons.flatMap((c) => c.network.filter((n) => /order promise/.test(n.callback ?? "")));

  if (create.some((x) => x.inv.actionCalls.some((a) => a.path === "order.create")) || sourceHas("createOrder", /\.order\s*\.\s*create\s*\(/)) {
    out.push("The order is created in the browser with actions.order.create().");
  } else {
    const endpoints = unique(
      [...create.flatMap((x) => x.inv.network), ...adopted].map((n) => `${n.method} ${endpointPath(n.url, ids)}`),
    );
    if (endpoints.length) out.push(`The order is created on the merchant's server (${joinList(endpoints)}).`);
    else if (buttons.some((c) => c.callbacks.some((cb) => cb.name === "createOrder"))) {
      next.push("createOrder has not run yet, so how the order is created is not known. Click the PayPal button on the page to capture it.");
    }
  }
  if (approve.some((x) => x.inv.actionCalls.some((a) => /^order\.(capture|authorize)$/.test(a.path))) || sourceHas("onApprove", /\.order\s*\.\s*(capture|authorize)\s*\(/)) {
    out.push("The payment is captured in the browser with actions.order.capture().");
  } else {
    const endpoints = unique(approve.flatMap((x) => x.inv.network.map((n) => `${n.method} ${endpointPath(n.url, ids)}`)));
    if (endpoints.length) out.push(`After approval the page calls the merchant's server (${joinList(endpoints)}).`);
  }
  return { points: out, next };
}

/**
 * Plain-English description of the integration: one headline sentence about the SDK, one point per
 * fact, and what the user should do to capture what has not run yet.
 */
export function describePayPal(model: Model): Summary {
  if (!model.detected) return { headline: "No PayPal SDK has been detected on this page yet.", points: [], next: [] };
  const parts: string[] = [];
  const next: string[] = [];

  const loads = model.loads;
  const v5 = loads.filter((l) => l.parsed.generation === "v5");
  const v6 = loads.filter((l) => l.parsed.generation === "v6");
  const versions = unique(model.globals.map((g) => g.version).filter(Boolean) as string[]);
  const wrapper = loads.find((l) => l.parsed.wrapper)?.parsed.wrapper;

  const sdkNames: string[] = [];
  if (v5.length || model.generations.includes("v5")) sdkNames.push("the PayPal JavaScript SDK v5");
  if (v6.length || model.generations.includes("v6")) sdkNames.push("the PayPal Web SDK v6");
  let first = `This page uses ${joinList(sdkNames) || "a PayPal SDK"}`;
  if (versions.length) first += ` (version ${versions.join(", ")})`;
  const braintree = loads.map((l) => sdkLoader(model, l)).find((l) => l.library === "braintree-web");
  if (braintree) first += braintree.confidence === "certain" ? ", loaded by the Braintree Web SDK" : ", probably loaded by the Braintree Web SDK";
  else if (wrapper) first += `, loaded through the ${wrapper} library`;
  else if (loads.length && loads.every((l) => l.insertedBy === "dynamic")) first += ", inserted by script rather than written in the HTML";
  if (model.env !== "unknown") first += `, in the ${model.env} environment`;
  parts.push(first + ".");

  if (loads.length > 1) parts.push(`The SDK script is loaded ${loads.length} times.`);

  if (v5.length) {
    const p = v5[0].parsed.params;
    const bits: string[] = [];
    bits.push(`currency ${p.currency ?? "USD (default)"}`);
    bits.push(`intent ${p.intent ?? "capture (default)"}`);
    if (p.vault === "true") bits.push("vault on");
    if (p.commit === "false") bits.push('commit=false ("Continue" flow)');
    const funding = (value: string) => joinList(value.split(",").map((v) => v.trim()).filter(Boolean));
    if (p["enable-funding"]) bits.push(`${funding(p["enable-funding"])} enabled`);
    if (p["disable-funding"]) bits.push(`${funding(p["disable-funding"])} disabled`);
    const clientId = p["client-id"];
    parts.push(
      `It is configured with ${bits.some((b) => b.includes(",")) ? bits.join("; ") : joinList(bits)}${clientId && SANDBOX_CLIENT_IDS.has(clientId.toLowerCase()) ? `, using PayPal's shared "${clientId}" sandbox client` : ""}.`,
    );
    const ns = v5[0].parsed.namespace;
    if (ns !== "paypal") parts.push(`The SDK is exposed as ${globalRef(ns)} instead of window.paypal.`);
  }

  const top = model.components.filter((c) => c.api !== "createInstance");
  if (top.length === 0) {
    parts.push("No PayPal component has been created yet.");
  } else {
    const counts = new Map<string, number>();
    for (const c of top) counts.set(c.api, (counts.get(c.api) ?? 0) + 1);
    const names = [...counts].map(([api, n]) => {
      // v6 factories read better as what they make: "a PayPal one-time payment session".
      const session = /^create(.+?)(PaymentSession|Session)$/.exec(api);
      const label = session
        ? `${session[1].replace(/([a-z])([A-Z])/g, "$1 $2").replace(/Pay Pal/g, "PayPal").replace(/One Time/, "one-time")} payment session`
        : api;
      return n > 1 ? `${label} (×${n})` : label;
    });
    const instance = model.components.find((c) => c.api === "createInstance");
    const v6Components = instance ? getPath(instance.config, ["components"]) : undefined;
    if (instance) {
      const auth = getPath(instance.config, ["clientToken"]) !== undefined ? "a client token" : "a client ID";
      parts.push(
        `It calls createInstance() with ${auth}${Array.isArray(v6Components) ? ` and the ${joinList(v6Components.filter((x): x is string => typeof x === "string"))} component${v6Components.length === 1 ? "" : "s"}` : ""}.`,
      );
    }
    parts.push(`It creates ${joinList(names)}.`);
    const modes = unique(
      top.flatMap((c) => c.methods.filter((m) => m.method === "start").map((m) => getPath(m.args[0], ["presentationMode"]))).filter((v): v is string => typeof v === "string"),
    );
    if (modes.length) parts.push(`Sessions are started with presentationMode ${joinList(modes)}.`);

    const standalone = unique(
      top.map((c) => getPath(c.config, ["fundingSource"])).filter((v): v is string => typeof v === "string"),
    );
    if (standalone.length) parts.push(`Standalone buttons are rendered for ${joinList(standalone)}.`);

    const containers = unique(top.flatMap((c) => renders(c).map((r) => r.target?.selector).filter(Boolean) as string[]));
    if (containers.length) parts.push(`Rendered into ${joinList(containers.slice(0, 4))}.`);

    const checkout = top.filter((c) => /^(Buttons|CardFields|HostedFields)$/.test(c.api) || /Session$/.test(c.api));
    const flow = describeOrderFlow(checkout);
    parts.push(...flow.points);
    next.push(...flow.next);

    const calls = top.flatMap(allNetwork);
    if (next.length === 0 && calls.length === 0 && checkout.length && !top.some((c) => c.invocations.length)) {
      next.push("No callback has run yet. Interact with the checkout on the page to see the order flow.");
    }
  }

  const messaging =
    model.components.some((c) => c.api === "Messages" || c.api === "createPayPalMessages") ||
    model.domElements.some((d) => d.kind === "message-attr" || d.tag === "paypal-message");
  if (messaging) parts.push("Pay Later messaging is present.");

  return { headline: parts[0], points: parts.slice(1), next };
}

/** The same description as one paragraph, for exports. */
export function summarizePayPal(model: Model): string {
  const { headline, points, next } = describePayPal(model);
  return [headline, ...points, ...next].join(" ");
}
