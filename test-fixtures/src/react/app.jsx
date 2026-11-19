// Acme Store — checkout built with @paypal/react-paypal-js.
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { PayPalButtons, PayPalScriptProvider } from "@paypal/react-paypal-js";

// "test" is PayPal's shared sandbox client. Put your own sandbox client ID here to use it.
const PAYPAL_OPTIONS = {
  clientId: "test",
  currency: "USD",
  intent: "capture",
  components: "buttons",
};

function log(message) {
  (window.__fixtureLog = window.__fixtureLog || []).push(message);
}

function Checkout() {
  const [status, setStatus] = useState("loading");

  async function createOrder() {
    const response = await fetch("/api/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cart: [{ sku: "ACME-HOODIE", quantity: 2 }] }),
    });
    const order = await response.json();
    log("order created: " + order.id);
    return order.id;
  }

  async function onApprove(data) {
    const response = await fetch(`/api/orders/${data.orderID}/capture`, { method: "POST" });
    const capture = await response.json();
    log("order captured: " + capture.status);
    setStatus("paid: " + capture.status);
  }

  return (
    <section>
      <div className="cart">
        Total: <strong>$98.00</strong>
      </div>
      <PayPalButtons
        style={{ layout: "horizontal", color: "blue" }}
        createOrder={createOrder}
        onApprove={onApprove}
        onError={(error) => setStatus("error: " + error.message)}
        onInit={() => {
          log("buttons ready");
          setStatus("ready");
        }}
      />
      <pre id="status">{status}</pre>
    </section>
  );
}

createRoot(document.getElementById("root")).render(
  <PayPalScriptProvider options={PAYPAL_OPTIONS}>
    <Checkout />
  </PayPalScriptProvider>,
);
