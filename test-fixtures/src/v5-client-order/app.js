// Acme Store checkout — the order is created and captured in the browser.
// (This is the pattern the inspector should flag.)

function setStatus(message) {
  document.getElementById("status").textContent += message + "\n";
  (window.__fixtureLog = window.__fixtureLog || []).push(message);
}

function cartTotal() {
  return "24.00";
}

paypal
  .Buttons({
    createOrder: function (data, actions) {
      return actions.order.create({
        intent: "CAPTURE",
        purchase_units: [
          {
            description: "Acme mug",
            amount: { currency_code: "EUR", value: cartTotal() },
          },
        ],
        application_context: { user_action: "CONTINUE", shipping_preference: "NO_SHIPPING" },
      });
    },
    onApprove: function (data, actions) {
      return actions.order.capture().then(function (details) {
        setStatus("captured " + details.id + " for " + details.payer.name.given_name);
      });
    },
  })
  .render("#paypal-buttons")
  .then(function () {
    setStatus("buttons rendered");
  });
