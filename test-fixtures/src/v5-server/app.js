// Acme Store checkout — PayPal buttons with orders created and captured on the server.

const CART = { items: [{ sku: "ACME-TSHIRT-M", quantity: 1 }], currency: "USD" };

function setStatus(message) {
  const status = document.getElementById("status");
  status.textContent += message + "\n";
  (window.__fixtureLog = window.__fixtureLog || []).push(message);
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error("Request to " + url + " failed with status " + response.status);
  }
  return response.json();
}

async function createOrderOnServer() {
  const order = await postJson("/api/orders", { cart: CART });
  setStatus("order created: " + order.id);
  return order.id;
}

async function captureOrderOnServer(data) {
  const capture = await postJson("/api/orders/" + data.orderID + "/capture", {});
  setStatus("order captured: " + capture.status);
  return capture;
}

function initPayPalCheckout() {
  const buttons = paypal.Buttons({
    style: { layout: "vertical", color: "gold", shape: "rect", label: "paypal" },
    createOrder: createOrderOnServer,
    onApprove: captureOrderOnServer,
    onCancel(data) {
      setStatus("buyer cancelled order " + data.orderID);
    },
    onError(error) {
      setStatus("checkout error: " + error.message);
    },
  });

  // Static helpers on the factory must keep working when it is instrumented.
  setStatus("framework drivers available: " + (typeof paypal.Buttons.driver === "function"));

  buttons
    .render("#paypal-button-container")
    .then(() => setStatus("buttons rendered"))
    .catch((error) => setStatus("render failed: " + error.message));
}

initPayPalCheckout();
