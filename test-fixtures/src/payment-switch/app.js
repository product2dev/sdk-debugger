// Acme Store checkout — a list of payment methods, as hosted checkouts build it. Card fields are
// shown first. Choosing PayPal loads the SDK again under the same namespace (with different
// parameters), hides the card form and replaces "Place order" with a PayPal button.

const NAMESPACE = "acmePaymentsPayPalSDK";
const loaded = {};

function setStatus(message) {
  document.getElementById("status").textContent += message + "\n";
  (window.__fixtureLog = window.__fixtureLog || []).push(message);
}

function loadSdk(params) {
  const src = "https://www.paypal.com/sdk/js?" + new URLSearchParams(params).toString();
  if (!loaded[src]) {
    loaded[src] = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.setAttribute("data-namespace", NAMESPACE);
      script.setAttribute("data-partner-attribution-id", "ACME_Cart_PPCP");
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("PayPal SDK failed to load"));
      document.head.appendChild(script);
    });
  }
  return loaded[src].then(() => window[NAMESPACE]);
}

function createOrder() {
  return fetch("/api/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
    .then((response) => response.json())
    .then((order) => order.id);
}

function onApprove(data) {
  return fetch("/api/orders/" + data.orderID + "/capture", { method: "POST" })
    .then((response) => response.json())
    .then((capture) => setStatus("order captured: " + capture.status));
}

let button;

function showCard() {
  if (button) {
    button.close();
    button = undefined;
  }
  document.getElementById("card-form").style.display = "";
  document.getElementById("place-order").style.display = "";
  return loadSdk({ "client-id": "test", currency: "USD", components: "card-fields", intent: "capture" }).then((sdk) => {
    const cardFields = sdk.CardFields({ createOrder, onApprove, onError: (e) => setStatus("card error: " + e.message) });
    if (!cardFields.isEligible()) return setStatus("card fields are not available");
    return Promise.all([
      cardFields.NumberField().render("#card-number"),
      cardFields.ExpiryField().render("#card-expiry"),
      cardFields.CVVField().render("#card-cvv"),
    ]).then(() => setStatus("card fields rendered"));
  });
}

function showPayPal() {
  document.getElementById("card-form").style.display = "none";
  document.getElementById("place-order").style.display = "none";
  return loadSdk({ "client-id": "test", currency: "USD", components: "buttons,card-fields", intent: "capture", commit: "true" }).then((sdk) => {
    button = sdk.Buttons({
      fundingSource: sdk.FUNDING.PAYPAL,
      style: { height: 40, color: "black", label: "checkout" },
      createOrder,
      onApprove,
      onCancel: () => setStatus("cancelled"),
      onError: (e) => setStatus("button error: " + e.message),
    });
    if (!button.isEligible()) return setStatus("paypal is not available");
    return button.render("#paypal-button-container").then(() => setStatus("paypal button rendered"));
  });
}

document.getElementById("methods").addEventListener("change", (e) => {
  (e.target.value === "paypal" ? showPayPal() : showCard()).catch((err) => setStatus("setup failed: " + err.message));
});

showCard().catch((err) => setStatus("setup failed: " + err.message));
