// Acme Store — PayPal Web SDK v6, one-time payment.

function setStatus(message) {
  document.getElementById("status").textContent += message + "\n";
  (window.__fixtureLog = window.__fixtureLog || []).push(message);
}

async function getBrowserSafeClientToken() {
  const response = await fetch("/api/client-token");
  const { accessToken } = await response.json();
  return accessToken;
}

async function createOrder() {
  const response = await fetch("/api/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cart: [{ sku: "ACME-POSTER", quantity: 1 }] }),
  });
  const order = await response.json();
  return { orderId: order.id };
}

async function captureOrder(orderId) {
  const response = await fetch("/api/orders/" + orderId + "/capture", { method: "POST" });
  return response.json();
}

const paymentSessionOptions = {
  async onApprove(data) {
    const capture = await captureOrder(data.orderId);
    setStatus("captured: " + capture.status);
  },
  onCancel(data) {
    setStatus("cancelled " + (data && data.orderId));
  },
  onError(error) {
    setStatus("error: " + error.message);
  },
};

async function setUpPayPalButton(sdkInstance) {
  const session = sdkInstance.createPayPalOneTimePaymentSession(paymentSessionOptions);
  const button = document.getElementById("paypal-button");
  button.removeAttribute("hidden");
  button.addEventListener("click", async () => {
    try {
      // The order promise is passed un-awaited so the click's user activation is kept.
      await session.start({ presentationMode: "auto" }, createOrder());
      setStatus("session finished");
    } catch (error) {
      setStatus("start failed: " + error.message);
    }
  });
}

window.onPayPalWebSdkLoaded = async function onPayPalWebSdkLoaded() {
  try {
    const clientToken = await getBrowserSafeClientToken();
    const sdkInstance = await window.paypal.createInstance({
      clientToken,
      components: ["paypal-payments"],
      pageType: "checkout",
    });
    const paymentMethods = await sdkInstance.findEligibleMethods({ currencyCode: "USD" });
    if (paymentMethods.isEligible("paypal")) {
      await setUpPayPalButton(sdkInstance);
      setStatus("paypal button ready");
    }
    if (paymentMethods.isEligible("paylater")) {
      const details = paymentMethods.getDetails("paylater");
      setStatus("pay later eligible: " + details.productCode);
    }
  } catch (error) {
    setStatus("setup failed: " + error.message);
  }
};
