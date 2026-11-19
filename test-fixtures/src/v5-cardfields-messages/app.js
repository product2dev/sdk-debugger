// Acme Store checkout — PayPal buttons, hosted card fields and Pay Later messaging.

const ORDER_TOTAL = 120.0;

function setStatus(message) {
  document.getElementById("status").textContent += message + "\n";
  (window.__fixtureLog = window.__fixtureLog || []).push(message);
}

function createOrder() {
  return fetch("/api/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cart: { total: ORDER_TOTAL, currency: "USD" } }),
  })
    .then((response) => response.json())
    .then((order) => order.id);
}

function onApprove(data) {
  return fetch("/api/orders/" + data.orderID + "/capture", { method: "POST" })
    .then((response) => response.json())
    .then((capture) => setStatus("captured: " + capture.status));
}

function onError(error) {
  setStatus("payment error: " + error.message);
}

function setUpMessages() {
  return paypal
    .Messages({
      amount: ORDER_TOTAL,
      pageType: "checkout",
      style: { layout: "text", logo: { type: "inline" } },
    })
    .render("#pp-message");
}

function setUpButtons() {
  return paypal.Buttons({ createOrder, onApprove, onError, onCancel: () => setStatus("cancelled") }).render("#paypal-button-container");
}

function setUpCardFields() {
  const cardFields = paypal.CardFields({
    createOrder,
    onApprove,
    onError,
    inputEvents: {
      onChange(state) {
        document.getElementById("card-submit").disabled = false;
        window.__lastCardState = state.emittedBy;
      },
    },
    style: { input: { "font-size": "16px" } },
  });

  if (!cardFields.isEligible()) {
    setStatus("card fields are not available");
    return Promise.resolve();
  }

  document.getElementById("card-submit").addEventListener("click", () => {
    cardFields.submit().then(() => setStatus("card submitted"));
  });

  return Promise.all([
    cardFields.NameField({ placeholder: "Name on card" }).render("#card-name"),
    cardFields.NumberField().render("#card-number"),
    cardFields.ExpiryField().render("#card-expiry"),
    cardFields.CVVField().render("#card-cvv"),
  ]);
}

Promise.all([setUpMessages(), setUpButtons(), setUpCardFields()]).then(() => setStatus("checkout ready"));
