# PayPal Web SDK surface — reference for the inspector

Verified 2026-11-18. This is the reference the detector, param tables and lint rules are built from.

**Sources**

| Tag | Source |
|---|---|
| CFG | <https://developer.paypal.com/sdk/js/v5/configuration> (`/sdk/js/configuration/` redirects here) |
| REF | <https://developer.paypal.com/sdk/js/v5/reference> (badged "JavaScript SDK v5 / CURRENT"). Note: `/sdk/js/reference/` is now the **v6** reference. |
| V1REF | <https://developer.paypal.com/sdk/js/v1/reference> (archived `HostedFields` reference) |
| PL | <https://developer.paypal.com/v5/pay-later/reference> and `/v5/pay-later/integrate` |
| V6D | <https://developer.paypal.com/docsai/developer/how-to/sdk/js/v6/configuration>, `/docsai/developer/upgrade/sdk/js/v5-v6` (read through a summarising fetch — lower fidelity) |
| TYPES | `github.com/paypal/paypal-js` → `packages/paypal-js/types/**` (v5) and `types/v6/**` |
| CONST | `github.com/paypal/paypal-sdk-constants` → `src/params.js`, `funding.js` |
| CLIENT | `github.com/paypal/paypal-sdk-client` → `src/config.js`, `script.js`, `global.js` |
| LIVE | The served bundles themselves: `https://www.paypal.com/sdk/js?client-id=test…` (5.0.585) and `https://www.sandbox.paypal.com/web-sdk/v6/core` (6.72.5) |
| SAMPLES | `github.com/paypal-examples/v6-web-sdk-sample-integration` |
| WRAP | `github.com/paypal/paypal-js` → `packages/paypal-js`, `packages/react-paypal-js` source, plus the published min bundles (`@paypal/paypal-js@11.3.0`, `@paypal/react-paypal-js@10.6.1`) |

Tip: appending `.md` to a developer.paypal.com docs URL returns clean markdown.

**Checked against the live scripts.** `npm run test:live` runs the extension against the real SDKs. On 2026-11-18 that passed with v5 `5.0.585` (Buttons captured, rendered, real button click → `createOrder` called through the wrapper) and the v6 core `6.72.6` (`createInstance` captured; it rejects the placeholder client token with "clientToken must be a valid JSON Web Token").

---

## 1. JS SDK v5 — `https://www.paypal.com/sdk/js?...`

### 1.1 Query params (CFG unless noted)

| Param | Values | Default | Meaning |
|---|---|---|---|
| `client-id` | REST client ID; `sb` shortcut | — | Account that sets up and settles the transaction |
| `merchant-id` | PayPal merchant ID (`*` + `data-merchant-id` for several) | automatic | Partner / marketplace integrations. Email addresses as merchant IDs are deprecated |
| `currency` | AUD BRL CAD CZK DKK EUR HKD HUF ILS JPY MYR MXN TWD NZD NOK PHP PLN GBP RUB SGD SEK CHF THB USD | `USD` | Transaction currency |
| `intent` | `capture`, `authorize`, `subscription` (with `vault=true`), `tokenize` (with `vault=true` + `createBillingAgreement`); older: `sale`, `order` | `capture` | Must match the intent of the API call |
| `components` | `buttons`, `marks`, `messages`, `funding-eligibility`, `hosted-fields`, `applepay` (+ `card-fields`, see 1.4) | `buttons` | Which components the script includes |
| `vault` | `true` / `false` | `false` | `true` shows only funding sources that can be saved (billing agreements, subscriptions) |
| `commit` | `true` / `false` | `true` | `true` = "Pay Now" (amount is final); `false` = "Continue" (amount may change after return). Must match the value used in the API call. Not applicable to subscriptions |
| `enable-funding` | card, credit, paylater, bancontact, blik, eps, giropay, ideal, mercadopago, mybank, p24, sepa, sofort, venmo | none | Force a funding source to be eligible |
| `disable-funding` | same list | none | Hide funding sources. Not to be used to disable advanced card payments |
| `disable-card` | visa, mastercard, amex, discover, jcb, elo, hiper | none | **Deprecated** |
| `buyer-country` | country code | by IP | "Only used in the sandbox. Don't pass this query parameter in production" |
| `locale` | e.g. `fr_FR` | automatic | Only if you must match the site language |
| `debug` | `true` / `false` | `false` | Larger debug build; testing only |
| `integration-date` | `YYYY-MM-DD` | client-id creation date | Backward-compatibility pin |

Internal, undocumented (CONST `SDK_QUERY_KEYS`): `env`, `cachebust`, `stage-host`, `stage-alias`, `cdn-registry`, `version`.

### 1.2 Script `data-*` attributes

| Attribute | Source | Meaning |
|---|---|---|
| `data-csp-nonce` | CFG | CSP nonce |
| `data-client-token` | CFG | Client token identifying the buyer (**secret — redact**) |
| `data-user-id-token` | CFG | OAuth `id_token` for returning-buyer / vault flows (**secret — redact**) |
| `data-page-type` | CFG | `product-listing`, `search-results`, `product-details`, `mini-cart`, `cart`, `checkout` (CONST also has `home`, `product`) |
| `data-partner-attribution-id` | CFG | BN code |
| `data-namespace` | PL, CONST (not on CFG) | Name of the global used instead of `paypal` |
| `data-sdk-integration-source` | CONST, TYPES (not in docs) | Integration-source tag (e.g. `react-paypal-js`, `button-factory`) |
| `data-client-metadata-id` | CONST, TYPES (not in docs) | Risk correlation id; meaning undocumented |
| `data-merchant-id` | CONST, TYPES (not in docs) | Comma-separated merchant IDs when `merchant-id=*` |
| `data-popups-disabled` | CONST (not in docs) | Merchant asks the SDK not to use popups |
| `data-js-sdk-library` | CONST, WRAP | Set by the loader: `paypal-js` or `react-paypal-js` |
| `data-react-paypal-script-id` | WRAP | Set by `PayPalScriptProvider`: `react-paypal-js-<hash>` |
| `data-uid-auto` | belter | Written by the SDK itself onto its script tag; ignore |

CONST-only, meaning unconfirmed: `data-amount`, `data-enable-3ds`, `data-sdk-client-token`, `data-shopper-session-id`, `data-user-experience-flow`.

### 1.3 JS API

**`paypal.Buttons(options)`** → instance with `render(container)`, `isEligible()` (REF); `close()`, `updateProps(props)`, `resume()`, `hasReturned()` (TYPES only).

| Option | Signature / notes | Source |
|---|---|---|
| `createOrder` | `(data:{paymentSource}, actions:{order:{create(body)}}) => Promise<string>` | REF, TYPES |
| `createSubscription` | `(data, actions:{subscription:{create, revise}}) => Promise<string>` | REF, TYPES |
| `createVaultSetupToken` | `() => Promise<string>` | TYPES |
| `createBillingAgreement` | `() => Promise<string>` | TYPES, CFG |
| `onApprove` | `(data:{orderID, payerID?, paymentID?, billingToken?, subscriptionID?, facilitatorAccessToken?, authCode?, vaultSetupToken?}, actions:{order?:{capture, authorize, get, patch}, subscription?, redirect, restart})` | REF, TYPES |
| `onCancel` | `(data:{orderID}, actions:{redirect})` | REF, TYPES |
| `onError` | `(err)` — catch-all | REF, TYPES |
| `onInit` | `(data, actions:{enable, disable})` | REF, TYPES |
| `onClick` | `(data:{fundingSource}, actions:{resolve, reject})` | REF, TYPES |
| `onShippingChange` | `(data, actions:{resolve, reject, order:{patch}})` — **Deprecated**: "See `onShippingAddressChange` and `onShippingOptionsChange`" | REF, TYPES |
| `onShippingAddressChange` | `(data:{errors, orderID, shippingAddress:{city,countryCode,postalCode,state}}, actions:{reject, buildOrderPatchPayload})` | REF |
| `onShippingOptionsChange` | `(data:{errors, orderID, selectedShippingOption}, actions:{reject, buildOrderPatchPayload})` | REF |
| `fundingSource` | a `paypal.FUNDING` value → standalone button | REF, TYPES |
| `style` | `layout` vertical/horizontal; `color` gold/blue/silver/white/black; `shape` rect/pill/sharp; `borderRadius`; `height` 25–55; `disableMaxHeight`; `disableMaxWidth`; `label` paypal/checkout/buynow/pay/installment (+subscribe/donate in TYPES); `period`; `tagline` | REF |
| `message` | `{amount, align, color, position}` (US only) | REF |
| `displayOnly` | `["vaultable"]` | REF |
| `appSwitchWhenAvailable` | boolean | TYPES |

- **`paypal.Marks({fundingSource?})`** → `isEligible()`, `render(container)` (REF).
- **`paypal.Messages(config)`** → `render(selector | Element | Element[])` (PL). Config: `amount` ("strongly recommended"), `currency`, `pageType`, `placement`, `style.{layout,logo,text,color,ratio}`, `onRender`, `onClick`, `onApply`. HTML form: an element with `data-pp-message` plus `data-pp-amount`, `data-pp-pageType`, `data-pp-placement`, `data-pp-style-*`; the SDK scans for it automatically.
- **`paypal.CardFields(options)`** (REF). Options: `createOrder`, `onApprove(data:{orderID, liabilityShift?})`, `onError` (all three required), `onCancel`, `inputEvents:{onChange,onFocus,onBlur,onInputSubmitRequest}`, `style`; `createVaultSetupToken` (TYPES). Instance: `isEligible()`, `submit()`, `getState()`, and field factories `NameField`, `NumberField`, `CVVField`, `ExpiryField`, each returning a field with `render`, `addClass`, `clear`, `focus`, `setAttribute`, `removeAttribute`, `removeClass`, `setMessage`, `close`.
- **`paypal.HostedFields`** (V1REF, legacy). Static `isEligible()` and `render({createOrder, fields, styles, ...})`; `render` resolves to a handler with `submit`, `on`, `getState`, `teardown`, …
- **Funding** (REF): `paypal.FUNDING` (PAYPAL, CARD, CREDIT, VENMO, PAYLATER, SEPA, BANCONTACT, EPS, GIROPAY, IDEAL, MERCADOPAGO, MYBANK, P24, SOFORT; CONST adds APPLEPAY, BLIK, TRUSTLY, OXXO, BOLETO, …), `paypal.getFundingSources()`, `paypal.isFundingEligible(source)`, `paypal.rememberFunding([sources])`.
- **`paypal.version`** — string (TYPES; not in docs).

### 1.4 Which `components=` value each API needs

| API | Component |
|---|---|
| `Buttons` | `buttons` (the default when `components` is omitted) |
| `Marks` | `marks` |
| `Messages` / `data-pp-message` | `messages` |
| `CardFields` | `card-fields` (REF overview and a CFG example; missing from CFG's table) |
| `HostedFields` | `hosted-fields` |
| `getFundingSources` / `isFundingEligible` / `rememberFunding` / `FUNDING` | `funding-eligibility` |
| Apple Pay | `applepay` |
| Venmo | no component — `enable-funding=venmo` with `buttons` |

### 1.5 How the v5 script sets up the global (LIVE)

`window[ns] = window[ns] || {}`, then each export is assigned with a plain `window[ns][key] = value` (lazy `__get__` exports are resolved first). If an older SDK instance is already on the namespace it calls `__internal_destroy__` and **`delete window[ns]`** before re-creating it; a v6 namespace found there is also deleted. The inspector therefore re-installs its trap after every SDK script load.

### 1.6 Sandbox vs production

There is **no documented client-side indicator**. The same `www.paypal.com/sdk/js` URL serves a sandbox or production build depending on the client ID. What the inspector uses:

- `client-id` of `sb`, `test` or `sandbox` → sandbox (CFG documents `sb`; CLIENT aliases all three to one fixed sandbox client ID).
- Hosts of the iframes and requests the SDK creates (`www.sandbox.paypal.com` vs `www.paypal.com`) — the most reliable observable, but an inference.
- A `buyer-country` param suggests sandbox.
- A real sandbox client ID cannot be told from a live one by format.

---

## 2. Web SDK v6 — `https://www.paypal.com/web-sdk/v6/core`

### 2.1 Script and globals (WRAP loader, SAMPLES, LIVE)

- Production `https://www.paypal.com/web-sdk/v6/core`; sandbox `https://www.sandbox.paypal.com/web-sdk/v6/core`. **The script host is the environment.**
- Only query param: `?debug=true`. Attributes read: `data-namespace`, `data-sdk-integration-source`, `nonce`. The paypal-js loader also writes `data-loading-state`.
- Globals: `window.__paypal_sdk__.v6` always. The public object `{createInstance, version, pageSessionId}` goes to `window[data-namespace]` if set; otherwise to **`window.paypal.v6` when `window.paypal` already exists** (v5 coexistence), else to `window.paypal`. With a custom namespace the core logs `Namespace conflict` if `namespace in window` is already true.
- Component scripts are injected by `createInstance`: `${origin}/web-sdk/v6.x.y/<component>`.
- A `paypal-sdk-v6-core-loaded` event is dispatched on `window`.

### 2.2 `paypal.createInstance(options)` → `Promise<SdkInstance>` (TYPES v6, LIVE)

Exactly one of `clientToken` or `clientId` (both or neither throws). Other options: `components: string[]`, `pageType` (`cart`, `checkout`, `home`, `mini-cart`, `product-details`, `product-listing`, `search-results`), `locale`, `partnerAttributionId`, `clientMetadataId`, `shopperSessionId`, `testBuyerCountry` (sandbox only), `merchantId`.

`components` values include `paypal-payments`, `paypal-guest-payments`, `paypal-messages`, `paypal-subscriptions`, `venmo-payments`, `paypal-legacy-billing-agreements`, `card-fields`, `applepay-payments`, `googlepay-payments`, and many local-payment-method `*-payments` components. LIVE adds `fastlane`, `paypal-billing-agreements`, `paypal-saved-payment-methods`, `bank-ach-payments`, `card-form`, `shopper-insights`.

### 2.3 Instance methods

- `findEligibleMethods({amount?, currencyCode?, paymentFlow?})` → `Promise<{isEligible(source), getDetails(source)}>`; `hydrateEligibleMethods(response)`; `updateLocale(locale)`; `updateClientToken(token)`.
- Session factories (TYPES v6):

| Component | Factories |
|---|---|
| `paypal-payments` | `createPayPalOneTimePaymentSession`, `createPayPalSavePaymentSession`, `createPayLaterOneTimePaymentSession`, `createPayPalCreditOneTimePaymentSession`, `createPayPalCreditSavePaymentSession` |
| `venmo-payments` | `createVenmoOneTimePaymentSession`, `createVenmoSavePaymentSession` |
| `paypal-guest-payments` | `createPayPalGuestOneTimePaymentSession` |
| `paypal-subscriptions` | `createPayPalSubscriptionPaymentSession` |
| `paypal-legacy-billing-agreements` | `createPayPalBillingAgreementWithoutPurchase` |
| `paypal-messages` | `createPayPalMessages` |
| `card-fields` | `createCardFieldsOneTimePaymentSession`, `createCardFieldsSavePaymentSession` |
| `applepay-payments` / `googlepay-payments` | `createApplePayOneTimePaymentSession` / `createGooglePayOneTimePaymentSession` |
| local payment methods | `create<Name>OneTimePaymentSession` |

Because factory names are open-ended, the inspector wraps **every instance method whose name starts with `create`** rather than a fixed list.

### 2.4 Session options, callbacks and methods (TYPES v6, SAMPLES)

- Options: `onApprove(data)`, `onCancel(data)`, `onError(err)`, `onComplete({paymentSessionState})`; one-time PayPal sessions add `orderId?`, `commit?`, `savePayment?`, `onShippingAddressChange`, `onShippingOptionsChange`. Guest sessions add `onWarn`.
- Callback data uses **`orderId`** (lowercase `d`), not v5's `orderID`: one-time `{orderId, fundingSource, payerId?, billingToken?}`; save `{vaultSetupToken, …}`; subscription `{subscriptionId, …}`.
- `session.start(presentationModeOptions = {presentationMode:"auto"}, promise?)`. `presentationMode`: `auto`, `popup`, `modal`, `redirect`, `payment-handler`, `direct-app-switch`; plus `fullPageOverlay`, `autoRedirect`. The second argument is a **promise** (not a callback) resolving to `{orderId}`, `{vaultSetupToken}`, `{subscriptionId}` or `{billingToken}`; samples pass it un-awaited to keep the user activation.
- Other session methods: `cancel()`, `destroy()`, `hasReturned()`, `resume()`.
- Messages: `createPayPalMessages({buyerCountry?, currencyCode?})` → `{fetchContent, createLearnMore}`.

### 2.5 Web components (TYPES v6, LIVE, SAMPLES)

`<paypal-button>`, `<venmo-button>` (`type` = buynow/checkout/donate/pay/subscribe), `<paypal-pay-later-button>` (`countryCode`, `productCode`), `<paypal-credit-button>`, `<paypal-basic-card-button>` inside `<paypal-basic-card-container>`, `<paypal-message>` (`amount`, `currency-code`, `auto-bootstrap`, …), `<apple-pay-button>`. LIVE also registers `<paypal-mark>`, `<venmo-mark>`, `<paypal-monogram>`.

---

## 3. Wrapper libraries (WRAP)

### 3.1 `@paypal/paypal-js` 11.3.0

- `loadScript(options)` — accepts camelCase or kebab-case. Keys starting with `data` (and `crossorigin`) become script attributes; everything else becomes a query param. `environment: "sandbox"` switches the base to `https://www.sandbox.paypal.com/sdk/js`; `sdkBaseUrl` overrides it.
- It marks the script with **`data-js-sdk-library="paypal-js"`** and inserts it at the top of `<head>`. If an identical script exists and the namespace is present it reuses it; otherwise it adds another script and never removes the old one.
- `@paypal/paypal-js/sdk-v6` exports `loadCoreSdkScript({environment, debug, dataNamespace, dataSdkIntegrationSource})`.

### 3.2 `@paypal/react-paypal-js` 10.6.1

- v5 exports: `PayPalScriptProvider` (`options`, `deferLoading`), `PayPalButtons` (`forceReRender`, `fundingSource`, `disabled`, `className`, plus the Buttons callbacks), `PayPalMarks`, `PayPalMessages`, `PayPalHostedFieldsProvider`, `PayPalHostedField`, `PayPalCardFieldsProvider`, `PayPalCardFieldsForm`, `PayPalNameField` / `NumberField` / `ExpiryField` / `CVVField`, `BraintreePayPalButtons`, `usePayPalScriptReducer`, `usePayPalHostedFields`, `usePayPalCardFields`, `FUNDING`, `SCRIPT_LOADING_STATE`, `DISPATCH_ACTION`.
- The provider tags the script with `data-react-paypal-script-id="react-paypal-js-<hash>"`, `data-sdk-integration-source="react-paypal-js"` and `data-js-sdk-library="react-paypal-js"`.
- `PayPalButtons` calls `window[namespace].Buttons({...proxyProps}).render(div)`, checks `isEligible()` first, and calls `close()` then re-renders when `forceReRender` or `fundingSource` change. **Callbacks are proxied**, so the function the SDK receives is a forwarding wrapper, not the merchant's function — its runtime source is not the merchant's code.
- v6 lives at `@paypal/react-paypal-js/sdk-v6`: `PayPalProvider`, `PayPalOneTimePaymentButton`, `usePayPal`, … It renders `<paypal-button>` and calls `createInstance` / `create…Session` / `session.start`.

### 3.3 Strings that survive minification (used by the static detector)

`"data-js-sdk-library"`, `"paypal-js"`, `"https://www.paypal.com/sdk/js"`, `"https://www.sandbox.paypal.com/sdk/js"`, `"/web-sdk/v6/core"`, `"data-react-paypal-script-id"`, `"react-paypal-js"`, `"usePayPalScriptReducer must be used within a PayPalScriptProvider"`, `"Failed to render <PayPalButtons /> component. "`, `"usePayPal must be used within a PayPalProvider"`.

---

## 3a. SDK loaded by Braintree

Read from braintree-web's source (`src/paypal-checkout/paypal-checkout.js` and `constants.js` on the `main` branch), not from developer.paypal.com:

- `paypalCheckoutInstance.loadPayPalSDK(options)` creates the `<script>` itself and inserts it at the top of `<head>`. The URL is `https://www.paypal.com/sdk/js?` plus the options as query params, with defaults `components=buttons`, and `intent=capture` + `currency=USD` (or `intent=tokenize` with `vault`). The `client-id` comes from the Braintree configuration unless passed.
- It sets `data-sdk-integration-source="BRAINTREE_WEB_SDK"`, `data-client-metadata-id` (Braintree's analytics session id), `data-page-type`, any `dataAttributes` the merchant passed, and in vault flows `data-user-id-token`.
- **The inspector treats `data-sdk-integration-source="BRAINTREE_WEB_SDK"` as proof** that Braintree loaded the SDK.
- **Not confirmed:** which braintree-web version started setting that tag. For an untagged, script-inserted v5 SDK on a page that also has Braintree's `paypal-checkout` script from `js.braintreegateway.com`, the inspector says "probably" — the merchant's own code could have inserted the script instead. Braintree bundled from npm (no `js.braintreegateway.com` script tag) and untagged is not detected.

## 4. What could not be confirmed in the docs

| Claim | Status | How the inspector treats it |
|---|---|---|
| `actions.order.create` / `actions.order.capture` are "deprecated" | **Not confirmed.** REF no longer documents them and every example calls the merchant's server, but no page says "deprecated". PayPal's own `AI-Toolkit` best-practice skill says to create orders server-side. | Rule says "client-side order creation/capture — server-side is recommended", severity warning, never "deprecated" |
| `HostedFields` is "deprecated" | Docs say **"legacy"** and point to an archived reference; the word "deprecated" is not used | Rule says "legacy", recommends `CardFields` |
| `commit` maps to the Orders API `user_action` (`PAY_NOW` / `CONTINUE`) | **Not confirmed.** CFG only says the `commit` value must match the API call | Rule compares `commit` with an observed `user_action` only when one is visible, low confidence |
| `data-page-type` / `pageType` is required for Pay Later messaging | **Not required.** Described as used for analytics; only `amount` is "strongly recommended" | Info-level rule |
| `vault=true` billing agreements are deprecated | Not confirmed | No rule |
| A reliable sandbox/production indicator | None documented | Heuristics in 1.6, confidence shown |
| `googlepay` as a v5 `components` value | Not on CFG/REF | Not checked by the components rule |
| v6 `loadingScreen` option on `start()`, `placement`/`style` on `createPayPalMessages` | Only in a summarised docs fetch; not in types or live bundles | Captured if present, not described |
| v6 general-availability status | No page states GA or beta. The v5 one-time guide carries a notice that new integrations should use v6, while the v5 reference is badged "CURRENT" | Not asserted anywhere |
| DOM attribute names for `<paypal-pay-later-button>` `countryCode` / `productCode` | Inferred, not observed | All attributes are captured as found |
