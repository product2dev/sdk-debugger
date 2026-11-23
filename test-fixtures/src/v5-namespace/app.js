// Acme Store — SDK loaded under a custom global (data-namespace="acme-pay"),
// rendering a standalone Pay Later button.

function setStatus(message) {
  document.getElementById("status").textContent += message + "\n";
  (window.__fixtureLog = window.__fixtureLog || []).push(message);
}

// Legacy helper: this part of the site still uses XMLHttpRequest.
function xhrPost(url, body) {
  return new Promise(function (resolve, reject) {
    var request = new XMLHttpRequest();
    request.open("POST", url);
    request.setRequestHeader("Content-Type", "application/json");
    request.onload = function () {
      if (request.status >= 200 && request.status < 300) resolve(JSON.parse(request.responseText));
      else reject(new Error("HTTP " + request.status));
    };
    request.onerror = function () {
      reject(new Error("network error"));
    };
    request.send(JSON.stringify(body));
  });
}

var sdk = window["acme-pay"];

setStatus("funding sources: " + sdk.getFundingSources().join(","));

var payLaterButton = sdk.Buttons({
  fundingSource: sdk.FUNDING.PAYLATER,
  style: { color: "white", label: "pay" },
  createOrder: function () {
    return xhrPost("/api/orders", { cart: { total: 75 } }).then(function (order) {
      return order.id;
    });
  },
  onApprove: function (data) {
    return xhrPost("/api/orders/" + data.orderID + "/capture", {}).then(function (capture) {
      setStatus("captured: " + capture.status);
    });
  },
  onShippingChange: function (data, actions) {
    return actions.resolve();
  },
  onError: function (error) {
    setStatus("error: " + error.message);
  },
});

// No isEligible() check before rendering a standalone button.
payLaterButton.render("#paylater-container").then(function () {
  setStatus("pay later button rendered; window.paypal is " + typeof window.paypal);
});
