# Test fixtures

Small "merchant" pages, one per integration pattern. Readable sources are in `src/`; `npm run fixtures`
minifies them with terser into `dist/` (git-ignored) so they look like real bundles.

| Fixture | Pattern | Source map |
|---|---|---|
| `v5-server` | v5 Buttons, order created and captured on the server | external |
| `v5-client-order` | v5 Buttons using `actions.order.create` / `capture` in the browser | none |
| `v5-cardfields-messages` | v5 Buttons + CardFields + Messages | inline |
| `v5-namespace` | v5 with `data-namespace`, standalone Pay Later button, XHR | none |
| `react` | `@paypal/react-paypal-js` (bundled with esbuild, then minified) | external |
| `v6-onetime` | v6 `createInstance` + one-time payment session | none |
| `duplicate-sdk` | SDK loaded twice with conflicting parameters | none |
| `spa-rerender` | SPA that re-renders buttons; hidden and missing containers | external |
| `late-sdk` | SDK added by script seconds after the page has painted | none |
| `payment-switch` | payment method list: card fields first, then the SDK loaded again for a PayPal button | none |
| `iframe-host` | the `v5-server` checkout inside a same-site iframe | — |

## Looking at them by hand

```
npm run serve:fixtures        # http://localhost:4173/
```

Opened in a normal browser, the pages load the **real** PayPal SDK from paypal.com.

- The v5 pages use `client-id=test`, PayPal's shared sandbox client, so the buttons render without any
  setup. To use your own sandbox app, replace `test` in the page's `<script src>` (and in
  `src/react/app.jsx`).
- The fixture server answers `/api/orders` etc. with **fake** order IDs. That is enough to inspect an
  integration, but PayPal will not accept them at approval.
- For real sandbox checkouts — and for the v6 page, which needs a real client token — give the server
  your sandbox credentials. **This is the one place to put them:**

  ```
  PAYPAL_SANDBOX_CLIENT_ID=<your sandbox client id> PAYPAL_SANDBOX_SECRET=<your sandbox secret> node test-fixtures/server.mjs
  ```

  (or edit the clearly marked `YOUR_SANDBOX_CLIENT_ID` placeholder at the top of `server.mjs`). Without
  them `/api/client-token` returns a placeholder and the real v6 SDK rejects it.

## In the automated tests

The end-to-end tests never contact PayPal: requests for the SDK script URLs are answered with the
stand-ins in `mock-sdk/`, which copy how the real scripts set up their globals and run
`createOrder` → `onApprove` when a mock button is clicked. `npm run test:live` is the exception: it
uses the real SDK.
