// Acme Store — the basket "loads" for a while before the checkout component mounts, and only the
// component asks for the PayPal SDK. The page has long been painted by then.

function setStatus(message) {
  document.getElementById("status").textContent += message + "\n";
  (window.__fixtureLog = window.__fixtureLog || []).push(message);
}

function loadPayPalSdk(params) {
  return new Promise(function (resolve, reject) {
    var script = document.createElement("script");
    // client-id=test is PayPal's shared sandbox client.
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

function mountCheckout() {
  return loadPayPalSdk({ "client-id": "test", currency: "USD" }).then(function (paypal) {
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
}

setStatus("loading basket");
// Stands in for the bundle, hydration and basket request a real page waits for.
setTimeout(mountCheckout, 2600);
