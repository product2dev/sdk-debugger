// Acme Store — a single-page app that sets up the PayPal buttons again on every "navigation"
// without closing the previous ones, and also renders into a hidden drawer.

function setStatus(message) {
  document.getElementById("status").textContent += message + "\n";
  (window.__fixtureLog = window.__fixtureLog || []).push(message);
}

function mountButtons(selector) {
  return paypal
    .Buttons({
      createOrder: () =>
        fetch("/api/orders", { method: "POST", body: "{}" })
          .then((r) => r.json())
          .then((o) => o.id),
      onApprove: (data) => setStatus("approved " + data.orderID),
      onError: (e) => setStatus("error " + e.message),
      onCancel: () => setStatus("cancelled"),
    })
    .render(selector);
}

function showView(name) {
  setStatus("view: " + name);
  // Bug: buttons are mounted again each time, and never closed.
  return mountButtons("#paypal-button-container");
}

document.getElementById("go-cart").addEventListener("click", () => showView("cart"));
document.getElementById("go-checkout").addEventListener("click", () => showView("checkout"));

showView("cart")
  .then(() => mountButtons("#drawer-buttons"))
  .then(() => mountButtons("#does-not-exist"))
  .catch((error) => setStatus("render failed: " + error.message))
  .then(() => setStatus("ready"));
