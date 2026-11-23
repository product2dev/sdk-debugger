// Local server for the fixture pages and a tiny stand-in for a merchant's backend.
//
//   node test-fixtures/server.mjs            → http://localhost:4173/
//
// By default the API returns fake orders, which is enough to see how a page integrates PayPal.
// To run real sandbox checkouts, start it with your own credentials:
//
//   PAYPAL_SANDBOX_CLIENT_ID=... PAYPAL_SANDBOX_SECRET=... node test-fixtures/server.mjs
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(here, "dist");

// >>> PUT YOUR SANDBOX CREDENTIALS HERE (or pass them as environment variables). <<<
const CLIENT_ID = process.env.PAYPAL_SANDBOX_CLIENT_ID || "YOUR_SANDBOX_CLIENT_ID";
const SECRET = process.env.PAYPAL_SANDBOX_SECRET || "";
const live = CLIENT_ID !== "YOUR_SANDBOX_CLIENT_ID" && SECRET !== "";
const API = "https://api-m.sandbox.paypal.com";

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".map": "application/json", ".json": "application/json" };

async function paypal(pathname, { method = "POST", body, auth, form } = {}) {
  const headers = { Authorization: auth, "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json" };
  const res = await fetch(API + pathname, { method, headers, body: form ?? (body ? JSON.stringify(body) : undefined) });
  return res.json();
}
const basic = () => "Basic " + Buffer.from(`${CLIENT_ID}:${SECRET}`).toString("base64");
async function accessToken(extra = "") {
  const token = await paypal("/v1/oauth2/token", { auth: basic(), form: "grant_type=client_credentials" + extra });
  return token.access_token;
}

let orderCounter = 0;

async function handleApi(req, res, url) {
  const send = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  await new Promise((r) => setTimeout(r, 15));

  if (url.pathname === "/api/client-token") {
    if (live) return send(200, { accessToken: await accessToken("&response_type=client_token") });
    return send(200, { accessToken: "PLACEHOLDER-CLIENT-TOKEN.replace-with-real-sandbox-credentials" });
  }
  if (url.pathname === "/api/orders" && req.method === "POST") {
    if (live) {
      const order = await paypal("/v2/checkout/orders", {
        auth: "Bearer " + (await accessToken()),
        body: { intent: "CAPTURE", purchase_units: [{ amount: { currency_code: "USD", value: "10.00" } }] },
      });
      return send(201, { id: order.id, status: order.status });
    }
    return send(201, { id: `FIXTURE-ORDER-${++orderCounter}`, status: "CREATED" });
  }
  const capture = /^\/api\/orders\/([^/]+)\/capture$/.exec(url.pathname);
  if (capture && req.method === "POST") {
    if (live) {
      const result = await paypal(`/v2/checkout/orders/${capture[1]}/capture`, { auth: "Bearer " + (await accessToken()) });
      return send(200, { id: result.id, status: result.status });
    }
    return send(200, { id: capture[1], status: "COMPLETED", payer: { email_address: "buyer@example.com" } });
  }
  if (url.pathname === "/api/fail") return send(500, { error: "simulated failure" });
  return send(404, { error: "not found" });
}

export function startServer(port = 4173) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);

      if (url.pathname === "/") {
        const fixtures = JSON.parse(await readFile(path.join(here, "fixtures.json"), "utf8"));
        const items = Object.entries(fixtures)
          .map(([name, f]) => `<li><a href="/${name}/">${name}</a> — ${f.description}</li>`)
          .join("");
        res.writeHead(200, { "Content-Type": TYPES[".html"] });
        return res.end(`<!doctype html><meta charset="utf-8"><title>Fixtures</title><link rel="stylesheet" href="/fixture.css"><h1>PayPal Integration Inspector — fixtures</h1><ul>${items}</ul>`);
      }

      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith("/")) rel += "index.html";
      const base = rel.startsWith("/mock-sdk/") ? here : distDir;
      const file = path.normalize(path.join(base, rel));
      if (!file.startsWith(base)) {
        res.writeHead(403);
        return res.end();
      }
      const body = await readFile(file);
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(body);
    } catch (err) {
      res.writeHead(err.code === "ENOENT" ? 404 : 500, { "Content-Type": "text/plain" });
      res.end(err.code === "ENOENT" ? "Not found" : String(err));
    }
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 4173;
  await startServer(port);
  console.log(`Fixtures: http://localhost:${port}/`);
  console.log(live ? "Using your PayPal sandbox credentials." : "Using fake orders (no PayPal credentials set).");
}
