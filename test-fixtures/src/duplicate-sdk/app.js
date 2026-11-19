// Acme Store — a "lazy loader" that adds the PayPal SDK again, with different parameters,
// even though the page already includes it.

function setStatus(message) {
  document.getElementById("status").textContent += message + "\n";
  (window.__fixtureLog = window.__fixtureLog || []).push(message);
}

function loadPayPalSdk(params) {
  return new Promise(function (resolve, reject) {
    var script = document.createElement("script");
    script.src = "https://www.paypal.com/sdk/js?" + new URLSearchParams(params).toString();
    script.onload = function () {
      resolve(window.paypal);
    };
    script.onerror = function () {
      reject(new Error("PayPal SDK failed to load"));
    };
    document.head.appendChild(script);
  });
}

setStatus("first SDK version: " + window.paypal.version);

loadPayPalSdk({ "client-id": "test", currency: "EUR", debug: "true" }).then(function (paypal) {
  setStatus("second SDK loaded");
  return paypal
    .Buttons({
      createOrder: function () {
        return fetch("/api/orders", { method: "POST", body: "{}" })
          .then(function (r) {
            return r.json();
          })
          .then(function (o) {
            return o.id;
          });
      },
      onApprove: function (data) {
        setStatus("approved " + data.orderID);
      },
      onError: function (e) {
        setStatus("error " + e.message);
      },
      onCancel: function () {
        setStatus("cancelled");
      },
    })
    .render("#paypal-button-container")
    .then(function () {
      setStatus("buttons rendered");
    });
});
