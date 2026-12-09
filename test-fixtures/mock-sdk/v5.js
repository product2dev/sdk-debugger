/*
 * MOCK of the PayPal JS SDK v5, used only by the automated tests in place of
 * https://www.paypal.com/sdk/js. It mimics how the real script sets up its global (see
 * docs/sdk-surface.md §1.5) and just enough behaviour to drive a checkout without PayPal.
 * Clicking a mock button runs: onClick → createOrder → onApprove.
 */
(function () {
  var script = document.currentScript;
  var url = new URL(script.src);
  var ns = script.getAttribute("data-namespace") || "paypal";
  var VERSION = "5.0.999-mock";
  var components = (url.searchParams.get("components") || "buttons").split(",");
  var registry = (window.__mockPayPalSDK = window.__mockPayPalSDK || { loads: 0, instances: [], orders: [], warnings: [] });
  registry.loads++;

  var existing = window[ns];
  if (existing) {
    if (!existing.__internal_destroy__) {
      throw new Error("Attempted to load sdk version " + VERSION + " on page, but window." + ns + " at version " + existing.version + " already loaded.");
    }
    existing.__internal_destroy__(new Error("New SDK instance loaded, existing instance destroyed"));
    delete window[ns];
  }
  window[ns] = window[ns] || {};
  window[ns].version = VERSION;

  var destroyed = false;
  var live = [];

  function resolveContainer(container) {
    if (typeof container === "string") return document.querySelector(container);
    return container && container.nodeType === 1 ? container : null;
  }

  function makeActions(kind, state) {
    var actions = {
      order: {
        create: function (payload) {
          var id = "MOCK-ORDER-" + (registry.orders.length + 1);
          registry.orders.push({ id: id, payload: payload, clientSide: true });
          return Promise.resolve(id);
        },
        capture: function () {
          return Promise.resolve({ id: state.orderID, status: "COMPLETED", payer: { email_address: "buyer@example.com", name: { given_name: "Test", surname: "Buyer" } } });
        },
        authorize: function () {
          return Promise.resolve({ id: state.orderID, status: "COMPLETED" });
        },
        get: function () {
          return Promise.resolve({ id: state.orderID, status: "APPROVED" });
        },
        patch: function () {
          return Promise.resolve();
        },
      },
      redirect: function (target) {
        state.redirectedTo = target;
        return Promise.resolve();
      },
      restart: function () {
        return Promise.resolve();
      },
    };
    if (kind === "click") {
      return { resolve: function () { return Promise.resolve(); }, reject: function () { state.rejected = true; return Promise.resolve(); } };
    }
    if (kind === "init") {
      return { enable: function () { state.enabled = true; return Promise.resolve(); }, disable: function () { state.enabled = false; return Promise.resolve(); } };
    }
    return actions;
  }

  function Buttons(config) {
    config = config || {};
    var state = { enabled: true, closed: false, container: null, element: null };
    var instance = {
      isEligible: function () {
        return config.fundingSource !== "sepa";
      },
      render: function (container) {
        var el = resolveContainer(container);
        if (!el) return Promise.reject(new Error("Document is ready and element " + container + " does not exist"));
        if (!instance.isEligible()) return Promise.reject(new Error("Buttons not eligible"));
        return new Promise(function (resolve) {
          setTimeout(function () {
            var button = document.createElement("button");
            button.type = "button";
            button.className = "mock-paypal-button";
            button.dataset.funding = config.fundingSource || "paypal";
            button.textContent = (config.fundingSource || "PayPal") + " (mock)";
            button.addEventListener("click", function () {
              instance.__click();
            });
            // Like the real SDK: one `.paypal-buttons` element holding the button's iframe, its
            // pre-render placeholder and a close detector.
            var wrapper = document.createElement("div");
            wrapper.className = "paypal-buttons paypal-buttons-context-iframe";
            ["__zoid__paypal_buttons__mock", "__zoid_prerender_frame__paypal_buttons_mock", "__detect_close_uid_mock"].forEach(function (name) {
              var frame = document.createElement("iframe");
              frame.name = name;
              frame.style.display = "none";
              wrapper.appendChild(frame);
            });
            wrapper.appendChild(button);
            el.appendChild(wrapper);
            state.container = el;
            state.element = wrapper;
            if (config.onInit) config.onInit({}, makeActions("init", state));
            resolve();
          }, 5);
        });
      },
      close: function () {
        state.closed = true;
        if (state.element) state.element.remove();
        return Promise.resolve();
      },
      updateProps: function (props) {
        Object.assign(config, props);
        return Promise.resolve();
      },
      // Test hooks -------------------------------------------------------------------------
      __click: function () {
        var flow = { orderID: null };
        var fail = function (err) {
          if (config.onError) config.onError(err);
          else setTimeout(function () { throw err; }, 0);
        };
        var p = Promise.resolve();
        if (config.onClick) {
          p = p.then(function () { return config.onClick({ fundingSource: config.fundingSource || "paypal" }, makeActions("click", flow)); });
        }
        // Like the real SDK: while PayPal's window is open, an overlay element sits in <body>.
        var overlay = null;
        var closeOverlay = function () { if (overlay) { overlay.remove(); overlay = null; } };
        return p
          .then(function () {
            if (flow.rejected) return null;
            overlay = document.createElement("div");
            overlay.id = "paypal-overlay-uid_mock";
            overlay.className = "paypal-checkout-sandbox";
            var frame = document.createElement("iframe");
            frame.className = "paypal-checkout-sandbox-iframe";
            frame.style.display = "none";
            overlay.appendChild(frame);
            document.body.appendChild(overlay);
            try { frame.contentDocument.body.innerHTML = '<div class="paypal-overlay-context-popup paypal-checkout-overlay"></div>'; } catch (e) {}
            if (config.createOrder) return config.createOrder({ paymentSource: config.fundingSource || "paypal" }, makeActions("order", flow));
            if (config.createSubscription) return config.createSubscription({}, makeActions("order", flow));
            return null;
          })
          .then(function (orderID) {
            closeOverlay();
            if (!orderID) return;
            flow.orderID = orderID;
            if (window.__mockPayPalSDK.nextOutcome === "cancel") {
              window.__mockPayPalSDK.nextOutcome = null;
              if (config.onCancel) return config.onCancel({ orderID: orderID }, makeActions("cancel", flow));
              return;
            }
            if (config.onApprove) {
              return config.onApprove(
                { orderID: orderID, payerID: "MOCKPAYER123", paymentSource: config.fundingSource || "paypal", facilitatorAccessToken: "A21AAmock-access-token-0123456789abcdef" },
                makeActions("order", flow),
              );
            }
          })
          .catch(function (err) { closeOverlay(); return fail(err); });
      },
    };
    live.push(instance);
    registry.instances.push(instance);
    return instance;
  }
  // The real factory carries static properties; wrappers must keep them reachable.
  Buttons.driver = function (name) {
    return "mock-driver:" + name;
  };
  Buttons.isChild = function () {
    return false;
  };

  function Marks(config) {
    return {
      isEligible: function () { return true; },
      render: function (container) {
        var el = resolveContainer(container);
        if (!el) return Promise.reject(new Error("Document is ready and element " + container + " does not exist"));
        var mark = document.createElement("span");
        mark.className = "mock-paypal-mark";
        mark.textContent = "PayPal mark (mock)";
        el.appendChild(mark);
        return Promise.resolve();
      },
    };
  }

  function renderMessage(el, config) {
    var span = document.createElement("span");
    span.className = "mock-paypal-message";
    span.textContent = "Pay in 4 interest-free payments (mock)";
    el.appendChild(span);
    if (config && config.onRender) config.onRender();
  }

  function Messages(config) {
    return {
      render: function (container) {
        var el = resolveContainer(container);
        if (!el) return Promise.reject(new Error("Messages: container not found"));
        renderMessage(el, config);
        return Promise.resolve();
      },
    };
  }

  function CardFields(config) {
    config = config || {};
    function field(kind) {
      return function (options) {
        return {
          render: function (container) {
            var el = resolveContainer(container);
            if (!el) return Promise.reject(new Error("CardFields: container " + container + " not found"));
            var frame = document.createElement("div");
            frame.className = "mock-card-field mock-card-" + kind;
            frame.textContent = kind + " field (mock iframe)";
            el.appendChild(frame);
            if (config.inputEvents && config.inputEvents.onChange) config.inputEvents.onChange({ emittedBy: kind, isFormValid: false, fields: {} });
            return Promise.resolve();
          },
          addClass: function () {}, clear: function () {}, focus: function () {}, setAttribute: function () {}, removeAttribute: function () {}, removeClass: function () {}, setMessage: function () {}, close: function () { return Promise.resolve(); },
        };
      };
    }
    return {
      isEligible: function () { return true; },
      getState: function () { return Promise.resolve({ isFormValid: true, fields: {}, errors: [] }); },
      submit: function () {
        var flow = {};
        return Promise.resolve()
          .then(function () { return config.createOrder({ paymentSource: "card" }); })
          .then(function (orderID) { flow.orderID = orderID; return config.onApprove({ orderID: orderID, liabilityShift: "POSSIBLE" }); })
          .catch(function (err) { if (config.onError) config.onError(err); else throw err; });
      },
      NameField: field("name"),
      NumberField: field("number"),
      CVVField: field("cvv"),
      ExpiryField: field("expiry"),
    };
  }

  var HostedFields = {
    isEligible: function () { return true; },
    render: function (options) {
      return Promise.resolve({
        submit: function () {
          return Promise.resolve().then(function () { return options.createOrder(); }).then(function (orderID) { return { orderId: orderID }; });
        },
        teardown: function () { return Promise.resolve(); },
      });
    },
  };

  var FUNDING = { PAYPAL: "paypal", VENMO: "venmo", PAYLATER: "paylater", CREDIT: "credit", CARD: "card", SEPA: "sepa", IDEAL: "ideal" };

  var exportsByComponent = {
    buttons: { Buttons: Buttons, FUNDING: FUNDING },
    marks: { Marks: Marks },
    messages: { Messages: Messages },
    "card-fields": { CardFields: CardFields },
    "hosted-fields": { HostedFields: HostedFields },
    "funding-eligibility": {
      FUNDING: FUNDING,
      getFundingSources: function () { return ["paypal", "paylater", "card"]; },
      isFundingEligible: function (source) { return source !== "sepa"; },
      rememberFunding: function () {},
    },
  };
  components.forEach(function (name) {
    var xports = exportsByComponent[name.trim()];
    if (!xports) return;
    Object.keys(xports).forEach(function (key) {
      window[ns][key] = xports[key];
    });
  });

  Object.defineProperty(window[ns], "__internal_destroy__", {
    enumerable: false,
    value: function () {
      destroyed = true;
      live.forEach(function (i) { i.close(); });
      delete window[ns];
    },
  });

  // Like the real SDK, messages declared in HTML are picked up automatically.
  if (components.indexOf("messages") !== -1) {
    var scan = function () {
      if (destroyed) return;
      document.querySelectorAll("[data-pp-message]").forEach(function (el) {
        if (!el.querySelector(".mock-paypal-message")) renderMessage(el);
      });
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scan);
    else scan();
  }
})();
