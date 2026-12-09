import type { ComponentModel, Model } from "../../analysis/model";
import type { Summary, SummaryFact } from "../types";
import { allNetwork, renders, sdkLoader } from "../../analysis/model";
import { describeFrameworks } from "../../shared/frameworks";
import { getPath } from "../../shared/serialize";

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

function describeOrderFlow(buttons: ComponentModel[]): { facts: SummaryFact[]; next: string[] } {
  const facts: SummaryFact[] = [];
  const next: string[] = [];
  const all = buttons.flatMap((c) => c.invocations.map((inv) => ({ c, inv })));
  const create = all.filter((x) => /^(createOrder|createSubscription|createVaultSetupToken|start\(\) order promise)$/.test(x.inv.name));
  const approve = all.filter((x) => x.inv.name === "onApprove");
  const sourceHas = (name: string, re: RegExp) => buttons.some((c) => c.callbacks.some((cb) => cb.name === name && re.test(cb.source)));
  const ids = orderIds(buttons);
  // v6: the request behind the order promise starts just before session.start().
  const adopted = buttons.flatMap((c) => c.network.filter((n) => /order promise/.test(n.callback ?? "")));

  if (create.some((x) => x.inv.actionCalls.some((a) => a.path === "order.create")) || sourceHas("createOrder", /\.order\s*\.\s*create\s*\(/)) {
    facts.push({ id: "order-creation", label: "Order creation", values: ["In the browser, with actions.order.create()"] });
  } else {
    const endpoints = unique(
      [...create.flatMap((x) => x.inv.network), ...adopted].map((n) => `${n.method} ${endpointPath(n.url, ids)}`),
    );
    if (endpoints.length) facts.push({ id: "order-creation", label: "Order creation", values: [`On the merchant's server (${joinList(endpoints)})`] });
    else if (buttons.some((c) => c.callbacks.some((cb) => cb.name === "createOrder"))) {
      facts.push({ id: "order-creation", label: "Order creation", values: ["Not known yet"], note: "createOrder has not run" });
      next.push("createOrder has not run yet, so how the order is created is not known. Start a checkout on the page to capture it.");
    }
  }
  if (approve.some((x) => x.inv.actionCalls.some((a) => /^order\.(capture|authorize)$/.test(a.path))) || sourceHas("onApprove", /\.order\s*\.\s*(capture|authorize)\s*\(/)) {
    facts.push({ id: "after-approval", label: "After approval", values: ["Captured in the browser, with actions.order.capture()"] });
  } else {
    const endpoints = unique(approve.flatMap((x) => x.inv.network.map((n) => `${n.method} ${endpointPath(n.url, ids)}`)));
    if (endpoints.length) facts.push({ id: "after-approval", label: "After approval", values: [`Calls the merchant's server (${joinList(endpoints)})`] });
  }
  return { facts, next };
}

/** Whether the merchant calls the SDK directly or through one of PayPal's (or Braintree's) libraries. */
function integrationFact(model: Model): SummaryFact | undefined {
  if (model.loads.length === 0) return undefined;
  const loaders = model.loads.map((l) => sdkLoader(model, l));
  const by = (library: string) => loaders.find((l) => l.library === library);
  // Why is on the "Loaded by" row; only the "direct" verdict needs its own reason.
  if (by("react-paypal-js")) return { id: "integration", label: "Integration", values: ["PayPal's react-paypal-js library"] };
  const braintree = by("braintree-web");
  if (braintree) {
    return {
      id: "integration",
      label: "Integration",
      values: [`${braintree.confidence === "likely" ? "Probably the " : "The "}Braintree Web SDK`],
      note: braintree.confidence === "likely" ? "Braintree's PayPal Checkout component is on the page" : "the script is tagged by Braintree's loader",
    };
  }
  if (by("paypal-js")) return { id: "integration", label: "Integration", values: ["PayPal's paypal-js loader"] };
  return {
    id: "integration",
    label: "Integration",
    values: ["Direct SDK calls"],
    note: "the SDK script carries no react-paypal-js or paypal-js attributes",
  };
}

/** What the merchant's page is built with: a framework, or none that shows. */
function frameworkFact(model: Model): SummaryFact {
  if (model.frameworks.length === 0) {
    return {
      id: "framework",
      label: "Framework",
      values: ["Vanilla JavaScript"],
      note: "no React, Next.js, Vue, Angular, Svelte or similar framework found on the page",
    };
  }
  // The most specific framework explains the verdict: Next.js rather than the React under it.
  const bases = new Set(model.frameworks.map((f) => f.base).filter(Boolean));
  const lead = model.frameworks.find((f) => !bases.has(f.id)) ?? model.frameworks[0];
  return { id: "framework", label: "Framework", values: [describeFrameworks(model.frameworks)], note: `found ${lead.source}` };
}

/**
 * Plain-English description of the integration: one headline sentence about the SDK, labelled
 * facts for the summary table, and what the user should do to capture what has not run yet.
 */
export function describePayPal(model: Model): Summary {
  if (!model.detected) return { headline: "No PayPal SDK has been detected on this page yet.", facts: [], next: [] };
  const facts: SummaryFact[] = [];
  const next: string[] = [];

  const loads = model.loads;
  const v5 = loads.filter((l) => l.parsed.generation === "v5");
  const v6 = loads.filter((l) => l.parsed.generation === "v6");
  const versions = unique(model.globals.map((g) => g.version).filter(Boolean) as string[]);
  const wrapper = loads.find((l) => l.parsed.wrapper)?.parsed.wrapper;

  const sdkNames: string[] = [];
  if (v5.length || model.generations.includes("v5")) sdkNames.push("the PayPal JavaScript SDK v5");
  if (v6.length || model.generations.includes("v6")) sdkNames.push("the PayPal Web SDK v6");
  let headline = `This page uses ${joinList(sdkNames) || "a PayPal SDK"}`;
  if (versions.length) headline += ` (version ${versions.join(", ")})`;
  const braintree = loads.map((l) => sdkLoader(model, l)).find((l) => l.library === "braintree-web");
  if (braintree) headline += braintree.confidence === "certain" ? ", loaded by the Braintree Web SDK" : ", probably loaded by the Braintree Web SDK";
  else if (wrapper) headline += `, loaded through the ${wrapper} library`;
  else if (loads.length && loads.every((l) => l.insertedBy === "dynamic")) headline += ", inserted by script rather than written in the HTML";
  if (model.env !== "unknown") headline += `, in the ${model.env} environment`;
  headline += ".";

  const integration = integrationFact(model);
  if (integration) facts.push(integration);
  facts.push(frameworkFact(model));

  if (v5.length) {
    const p = v5[0].parsed.params;
    const bits: string[] = [];
    bits.push(`currency ${p.currency ?? "USD (default)"}`);
    bits.push(`intent ${p.intent ?? "capture (default)"}`);
    if (p.vault === "true") bits.push("vault on");
    if (p.commit === "false") bits.push('commit=false ("Continue" flow)');
    facts.push({ id: "configuration", label: "Configuration", values: [bits.join(" · ")] });
  }

  const top = model.components.filter((c) => c.api !== "createInstance");
  const instance = model.components.find((c) => c.api === "createInstance");
  if (instance) {
    const v6Components = getPath(instance.config, ["components"]);
    const auth = getPath(instance.config, ["clientToken"]) !== undefined ? "a client token" : "a client ID";
    facts.push({
      id: "instance",
      label: "createInstance()",
      values: [
        `With ${auth}${Array.isArray(v6Components) ? ` and the ${joinList(v6Components.filter((x): x is string => typeof x === "string"))} component${v6Components.length === 1 ? "" : "s"}` : ""}`,
      ],
    });
  }
  if (top.length) {
    const modes = unique(
      top.flatMap((c) => c.methods.filter((m) => m.method === "start").map((m) => getPath(m.args[0], ["presentationMode"]))).filter((v): v is string => typeof v === "string"),
    );
    if (modes.length) facts.push({ id: "presentation-mode", label: "Presentation mode", values: [joinList(modes)] });

    const containers = unique(top.flatMap((c) => renders(c).map((r) => r.target?.selector).filter(Boolean) as string[]));
    if (containers.length) facts.push({ id: "rendered-into", label: "Rendered into", values: containers, code: true });

    const checkout = top.filter((c) => /^(Buttons|CardFields|HostedFields)$/.test(c.api) || /Session$/.test(c.api));
    const flow = describeOrderFlow(checkout);
    facts.push(...flow.facts);
    next.push(...flow.next);

    const calls = top.flatMap(allNetwork);
    if (next.length === 0 && calls.length === 0 && checkout.length && !top.some((c) => c.invocations.length)) {
      next.push("No callback has run yet. Start a checkout on the page to see the order flow.");
    }
  }

  const messaging =
    model.components.some((c) => c.api === "Messages" || c.api === "createPayPalMessages") ||
    model.domElements.some((d) => d.kind === "message-attr" || d.tag === "paypal-message");
  if (messaging) facts.push({ id: "messaging", label: "Pay Later messaging", values: ["Present"] });

  return { headline, facts, next };
}

/** The same description as one paragraph, for exports. */
export function summarizePayPal(model: Model): string {
  const { headline, facts, next } = describePayPal(model);
  return [headline, ...facts.map((f) => `${f.label}: ${f.values.join(", ")}.`), ...next].join(" ");
}
