/*
 * MOCK of the PayPal Web SDK v6 core, used only by the automated tests in place of
 * https://www.sandbox.paypal.com/web-sdk/v6/core. Global setup mirrors the real core
 * (docs/sdk-surface.md §2.1), including the "Namespace conflict" warning.
 */
(function () {
  var script = document.currentScript;
  var ns = script.getAttribute("data-namespace");
  var VERSION = "6.0.999-mock";
  var registry = (window.__mockPayPalSDK = window.__mockPayPalSDK || { loads: 0, instances: [], orders: [], warnings: [] });
  registry.loads++;
  registry.sessions = registry.sessions || [];

  function defineButton(tag, label) {
    if (customElements.get(tag)) return;
    customElements.define(
      tag,
      class extends HTMLElement {
        connectedCallback() {
          if (this.shadowRoot) return;
          var root = this.attachShadow({ mode: "open" });
          var button = document.createElement("button");
          button.textContent = label + " (mock)";
          root.appendChild(button);
        }
      },
    );
  }
  defineButton("paypal-button", "PayPal");
  defineButton("venmo-button", "Venmo");
  defineButton("paypal-pay-later-button", "Pay Later");
  defineButton("paypal-message", "Pay Later message");

  function makeSession(kind, options) {
    options = options || {};
    var session = {
      kind: kind,
      start: function (presentation, orderPromise) {
        registry.sessions.push({ kind: kind, presentation: presentation });
        return Promise.resolve(orderPromise)
          .then(function (result) {
            if (!result || !result.orderId) throw new Error("start(): expected the promise to resolve to { orderId }");
            if (registry.nextOutcome === "cancel") {
              registry.nextOutcome = null;
              if (options.onCancel) options.onCancel({ orderId: result.orderId });
              return;
            }
            if (options.onApprove) return options.onApprove({ orderId: result.orderId, payerId: "MOCKPAYER123", fundingSource: "paypal" });
          })
          .then(function () {
            if (options.onComplete) options.onComplete({ paymentSessionState: "approved" });
          })
          .catch(function (err) {
            if (options.onError) options.onError(err);
            else throw err;
          });
      },
      cancel: function () {},
      destroy: function () {},
      hasReturned: function () {
        return false;
      },
      resume: function () {
        return Promise.resolve();
      },
    };
    return session;
  }

  function createInstance(options) {
    return new Promise(function (resolve, reject) {
      if (!options) return reject(new Error("createInstance parameters are invalid: must provide an object to createInstance"));
      if (options.clientToken && options.clientId) return reject(new Error("createInstance parameters are invalid: must provide only clientToken or clientId"));
      if (!options.clientToken && !options.clientId) return reject(new Error("createInstance parameters are invalid: clientToken or clientId is required"));
      var components = options.components || ["paypal-payments"];
      var instance = {
        findEligibleMethods: function () {
          return Promise.resolve({
            isEligible: function (source) {
              return source === "paypal" || source === "paylater";
            },
            getDetails: function (source) {
              return source === "paylater" ? { canBeVaulted: false, countryCode: "US", productCode: "PAYLATER" } : { canBeVaulted: true };
            },
          });
        },
        updateLocale: function () {},
      };
      if (components.indexOf("paypal-payments") !== -1) {
        instance.createPayPalOneTimePaymentSession = function (o) { return makeSession("paypal", o); };
        instance.createPayLaterOneTimePaymentSession = function (o) { return makeSession("paylater", o); };
        instance.createPayPalSavePaymentSession = function (o) { return makeSession("paypal-save", o); };
      }
      if (components.indexOf("venmo-payments") !== -1) {
        instance.createVenmoOneTimePaymentSession = function (o) { return makeSession("venmo", o); };
      }
      if (components.indexOf("paypal-messages") !== -1) {
        instance.createPayPalMessages = function () {
          return { fetchContent: function () { return Promise.resolve({ content: "mock" }); }, createLearnMore: function () { return {}; } };
        };
      }
      registry.instances.push(instance);
      setTimeout(function () { resolve(instance); }, 5);
    });
  }

  window.__paypal_sdk__ = window.__paypal_sdk__ || {};
  window.__paypal_sdk__.v6 = { createInstance: createInstance, version: VERSION };
  var pub = { createInstance: createInstance, version: VERSION, pageSessionId: "mock-session" };
  if (ns) {
    if (ns in window) {
      var message = "Namespace conflict: window." + ns + " already exists. Overwriting existing namespace.";
      registry.warnings.push(message);
      console.warn(message);
    }
    window[ns] = pub;
  } else if (window.paypal) {
    window.paypal.v6 = pub;
  } else {
    window.paypal = pub;
  }
  window.dispatchEvent(new Event("paypal-sdk-v6-core-loaded"));
})();
