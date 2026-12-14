# PayPal Integration Inspector

A Chrome extension (Manifest V3) that shows how a merchant page integrates the PayPal Web SDK. It
pulls the PayPal-specific setup out of bundled, minified JavaScript and presents it in a DevTools
panel: the SDK script and its parameters, every component the page creates, the source of each
callback, where in the bundle that code lives, what happened when the checkout ran, and a list of
integration problems.

It is read-only and local. Nothing it captures leaves your browser.

Covers the PayPal JavaScript SDK v5 (`/sdk/js`), the Web SDK v6 (`/web-sdk/v6/core`), and
integrations that go through `@paypal/paypal-js` or `@paypal/react-paypal-js`.

## Install

```
npm install
npm run build
```

Then in Chrome: `chrome://extensions` → turn on **Developer mode** → **Load unpacked** → choose the
`dist/` folder. (`dist/` is a build output and is git-ignored; run `npm run build` after pulling.)

Requires Chrome 111 or newer and Node 20 or newer to build.

## Use it on a merchant site

1. Open the merchant's page.
2. Click the extension's toolbar icon and turn on **Enable on this site**. Chrome asks for access to
   that one site; the tab then reloads with the inspector running. It stays enabled for that site
   until you turn it off.
3. Open DevTools and choose the **PayPal** panel (it may be under the `»` overflow).
4. Use the page: click the PayPal button, go through checkout. The panel fills in as things happen.
   Events captured before you opened the panel are kept and shown.

The toolbar badge shows a green ✓ when PayPal is detected with no problems, or the number of errors
and warnings.

The inspector does nothing on a site until you enable it there, and enabling always reloads the
tab, because it has to be in place before the page's own scripts run.

## Sending a debug bundle to the SDK team

A debug bundle is one `.zip` file with everything the extension knows about a checkout: what the
inspector captured (the SDK setup, every callback run, the issues found) and the network log (a
"HAR" file) of the same page load. You do not need DevTools to make one:

1. Open the merchant's page and click the extension's toolbar icon.
2. Click **Record debug bundle**. The first time on a site, Chrome asks for access to it (the
   inspector needs that; the site then stays enabled). The page reloads once, with the inspector
   and the recording both running.
3. Go through the checkout until you have seen the problem. While recording, Chrome shows a bar
   saying the extension "started debugging this browser" and the toolbar icon says **REC**. Both are
   expected. Closing that bar ends the recording (what was recorded so far is kept).
4. Click the toolbar icon again and click **Stop & download**. The file
   (`paypal-debug-<site>-<date>-<time>.zip`) lands in your Downloads folder.

What is in it:

| File | Contents |
|---|---|
| `report.md` | The integration report: summary, issues with their evidence, SDK loads, components, callbacks and the page's PayPal code. Read this first. |
| `capture.json` | The same report as data, one entry in `pages` per page of the recording, each with the raw events the inspector captured. |
| `network.har` | The network log. Opens in the Network tab of any browser's developer tools. Requests the page made inside a PayPal callback carry a `_paypalInspector` field naming the callback (`createOrder`, `onApprove`…), the page and the component, so they can be found in `capture.json`. |
| `manifest.json` | Extension and browser version, when it was recorded, the pages it covers, whether it is redacted, and notes on anything that is missing. |

- **Checkouts that span pages are kept whole.** If the shop moves from the checkout page to a
  confirmation page, what the inspector captured on each page is in the bundle, not just the last.
- **One privacy setting for every file.** **Hide passwords, cookies and other private details** (on
  by default) applies to the report, the events and the network log alike.
- If you decline Chrome's request for access to the site, only the network log is recorded, and the
  bundle says so.
- Building the bundle reads the page's scripts to locate its PayPal code, which can take a few
  seconds. Keep the popup open until it says the file was saved; the recording is kept until its
  tab closes, so the bundle can be downloaded again.
- With DevTools open, the **PayPal** panel's **Export** menu has **Download debug bundle (.zip)**
  for the page it is showing. Its network log is what DevTools has seen since it was opened, which
  has no response bodies; the manifest notes that.

### The network log on its own

**Record the network log only (.har)**, under the main button, records just the HAR file
(`network-log-<site>-<date>-<time>.har`). It works on any http or https page and does not need
access to the site or **Enable on this site**. After a bundle recording, **Download the network log
only (.har)** saves the HAR from that same recording.

- **What is recorded:** every request of the tab, of the frames inside it (PayPal's buttons and card
  fields) and of the windows it opens (PayPal's checkout window), with headers, timings, request
  bodies and text response bodies (HTML, scripts, JSON…). Images, fonts and other binary bodies are
  left out, as are bodies over 5 MB. WebSocket messages are not recorded.
- **Private details are removed by default:** cookie values, `Authorization` and other credential
  headers, tokens, passwords, emails and other personal details in URLs and bodies are replaced with
  `[redacted]`. Cookie and header names are kept, and so is a `clientToken` / `client_token` field
  in a JSON body. This is best effort — values are recognised by
  their name or shape — so look through a file before sending it to anyone. Untick **Hide passwords,
  cookies and other private details** to save everything exactly as it was sent.
- A recording is held in memory only and is discarded when its tab closes. It is lost if the browser
  shuts the extension's background worker down, which Chrome before version 118 may do if the page
  is silent for 30 seconds.
- With DevTools open, the **PayPal** panel has a **Download network log (HAR)** button instead. It
  saves what DevTools itself has seen since it was opened (no extra permission and no bar, but no
  response bodies either), redacted unless **Show raw** is on.

## What each tab shows

| Tab | Contents |
|---|---|
| **Summary** | SDK generation and version, what loaded the SDK (the page's HTML, its own script, react-paypal-js / paypal-js, or the Braintree Web SDK — see below), environment (sandbox / production, with the reason), client ID, components loaded and in use, funding sources enabled or disabled, issue counts, and a plain-English paragraph describing the integration. Once a button has rendered, **Time to first button** splits the wait into four consecutive phases: before the SDK was requested, the SDK's download and start-up, the page's own code between the SDK being ready and `render()`, and the render itself. |
| **SDK Load** | One section per SDK script: every query parameter and `data-*` attribute with its value and what it means, defaults that apply because a parameter is absent, how the script was inserted, which page code added it (for a script inserted by code: the call stack where its `src` was set), and which global it uses. |
| **Components** | One card per `Buttons` / `CardFields` / `Messages` / `Marks` / `HostedFields` call and per v6 instance or session: the config and style, each callback's source (pretty-printed and highlighted), the call site in the bundle (and in the original source when a source map is available), the render target and whether it existed and was visible, every time a callback ran with its arguments, result, duration, any `actions.order.*` calls, and the network requests it made. |
| **Timeline** | Everything in order, timed from the moment the page started loading: the page's own milestones (first byte, first contentful paint, DOMContentLoaded, largest contentful paint, load), SDK load, component creation, render, callbacks, requests, errors. **Checkout attempts** lists each click on a PayPal button from click to outcome (see below). A table at the top shows, for each SDK script, how long after page load its tag was reached, its download started and ended, and it finished running. Filter by type. |
| **Code** | The merchant's own code that uses the SDK, pretty-printed, with the original source when a source map is reachable. It leads with **Where this page calls the SDK**: the functions seen creating components at runtime (located from the call stack, so aliased or renamed calls are found too), each with the issues that apply to it and the callbacks it passed. Below that is other PayPal code found by parsing the scripts but not seen running. PayPal's own scripts are never shown. Matches on generic names only (`clientId`, `.loadScript()`…) with no mention of PayPal nearby are hidden behind a "low-confidence matches" toggle. |
| **Issues** | Integration checks, each with severity, confidence, the evidence that triggered it, and a link to the relevant PayPal docs. |

Wherever a captured value is a JWT (or base64-encoded JSON, as some client tokens are), the panel
marks it and lets you open it to read its header and payload as JSON, with the issued and expiry
times as dates. Nothing is verified; the token is only decoded. Tokens that are redacted have to be
revealed with **Show raw** before they can be opened.

Toolbar: **Show raw** (off by default) reveals tokens and personal data; **Capture bodies** (off by
default) also records request and response bodies of calls made inside PayPal callbacks;
**Export** downloads a debug bundle, or copies or downloads a Markdown or JSON report of everything; **Clear** discards what was
captured for the page.

### Checkout attempts

Once a buyer clicks a PayPal button, the Timeline tab groups what follows into an attempt:

- the page's callbacks (`onClick`, `createOrder`, shipping callbacks, `onApprove` / `onCancel` /
  `onError`) with their requests, durations and errors, and the order ID that `createOrder` returned;
- **Inside createOrder** (and inside `onApprove`): every API call made while the callback ran,
  including calls made by the functions it calls, in order, with status and timing; the chain of
  functions that led to each call (`createOrderOnServer → postJson`), linked to their code; what
  the callback returned to the SDK; and the problems that can be read off those facts — a missing
  or non-string return value, a failed request the callback did not turn into an error, a direct
  browser call to PayPal's REST API, a slow callback. With **Capture bodies** on, PayPal's error
  name, issue and `debug_id` are pulled out of the response;
- when PayPal's window opened and closed, and whether it was a popup or the in-page overlay the SDK
  falls back to. PayPal's button iframe opens the popup itself, so this is read from the overlay
  element the SDK adds to the page while the window is open;
- the outcome: approved, cancelled, error, order creation failed, stopped by the page's `onClick`,
  window closed with no callback, or still in progress;
- how far the buyer got. A shipping callback means they logged in and reached the review step.
  With "Follow the PayPal window" on, the last PayPal page they were on is named
  (for example `/checkoutweb/genericError (error code DEFAULT)`).

## Checks

| Rule | Flags |
|---|---|
| `duplicate-sdk-load` | SDK loaded more than once into the same global; error if the parameters or client IDs conflict |
| `sandbox-in-production` | Sandbox SDK or client on a host that looks live |
| `debug-in-production`, `buyer-country-in-production` | Test-only parameters on a live host |
| `currency-intent-mismatch` | Currency or intent in the SDK URL differs from the order that was created (when the order is observable) |
| `client-side-order` | `actions.order.create` / `capture` in the browser instead of on the server |
| `deprecated-api` | `onShippingChange` (deprecated), `HostedFields` (legacy), `disable-card` (deprecated) |
| `missing-handlers` | No `onError` (warning) or `onCancel` (info) |
| `component-not-loaded` | A component is used but not listed in `components=` |
| `funding-disabled` | `disable-funding` hides Pay Later, Venmo, Credit or cards (a question for the merchant, not a bug) |
| `paylater-messaging` | No Pay Later messaging on the page, or a message without amount or page type |
| `standalone-eligibility` | Standalone funding-source button rendered without `isEligible()` |
| `render-target` | Container missing; same container rendered into repeatedly |
| `hidden-render` | A component is rendered into a container that is hidden when `render()` is called. Names what hides it and how long the render still took, and points to the visible copy when the same component was rendered into a visible container within two seconds (typically a responsive layout that mounts the phone and desktop checkout together) |
| `commit-mismatch` | `commit` disagrees with the order's `user_action`, or `onApprove` does not capture under `commit=true` |
| `callback-errors` | A callback threw, a promise rejected or never settled, a request from a callback failed, the SDK failed to load |
| `late-sdk-load` | The SDK script is added by code a second or more after the page's first contentful paint (warning from two seconds); names the code that added it and how much of the time to first button went by first. Not raised after a route change without a reload; a low-confidence note if the visitor had already clicked or typed |

Wording follows what PayPal's docs actually say — see "What could not be confirmed" in
[`docs/sdk-surface.md`](docs/sdk-surface.md). In particular, client-side order creation is reported
as "server-side is recommended", not "deprecated", because the docs do not call it deprecated.

## How it works

1. **Runtime instrumentation** (the source of truth). A script is registered for the enabled site
   with `chrome.scripting.registerContentScripts` (`world: "MAIN"`, `document_start`, all frames). It
   traps `window.paypal` (and any `data-namespace`), wraps the SDK's entry points, and records each
   call: config, callback sources, call-site stack, render target. Callbacks are wrapped to record
   when they run, with what, what they return, and which `fetch` / XHR calls they make.
2. **SDK script analysis.** Every SDK `<script>` — in the HTML or inserted later — is parsed.
3. **Static bundle analysis.** The panel reads the page's scripts (from DevTools), parses them with
   acorn (falling back to a tolerant parser), extracts the code around PayPal-related matches,
   pretty-prints it with Prettier, and applies source maps with the `source-map` library. Runtime
   call sites are matched to these findings by position.
4. **Lint rules** run over the result.

Events travel: page script → `window.postMessage` → isolated-world content script → service worker
(buffered per tab) → panel.

### Staying invisible to the page

The merchant's checkout must behave identically, so:

- Entry points and callbacks are wrapped with function `Proxy`s: `this`, return values, thrown
  errors, `name`, `length`, static properties and `new` all pass through. The merchant's config
  object is never modified; SDK instances are instrumented in place so identity is preserved.
- Requests and responses are only observed. A response body is read from a clone, and only when
  **Capture bodies** is on.
- Promises are observed in a way that keeps Chrome's "unhandled rejection" reporting exactly as it
  was, and the inspector never reads `error.stack` on a page error — doing so turns out to make
  Chrome report rejections it would otherwise suppress for cross-origin scripts.
- The end-to-end tests run every fixture with and without the extension and require the page log,
  console output, network calls and SDK state to be identical.

## Privacy

- Permissions: `scripting`, `storage`, `activeTab`, `debugger`. Host access is optional and
  requested per site when you enable it. No content scripts are declared in the manifest.
- `debugger` is used only to record a network log from the popup. Chrome does not allow it to be an
  optional permission, so it is granted at install, where Chrome describes it as "Access the page
  debugger backend" and "Read and change all your data on all websites". The debugger is attached
  only while a recording runs, and only to the tab you record. A network log is saved to your own
  disk and sent nowhere.
- No analytics, no remote code, no servers. The service worker and content scripts contain no
  network calls at all. The panel re-fetches a page's own scripts and source maps only when DevTools
  cannot supply them.
- Card numbers and CVVs are removed inside the page, before anything is stored, whatever the
  settings (PayPal's card fields are in PayPal's iframes anyway, which the inspector does not
  touch).
- In the panel and in exports, ID tokens, access tokens, emails, names, addresses and payer IDs are
  redacted unless **Show raw** is on. Client IDs and client tokens (`clientToken`,
  `data-client-token`) are shown in full: they are issued for the browser and sit in the page for
  any visitor to read. An export made with **Show raw** on says so at the top.
- **Following the PayPal window is optional and off by default.** The "Follow the PayPal window"
  switch in the toolbar popup asks for access to `paypal.com`. With it, Chrome tells the extension
  the URL of PayPal's checkout window as the buyer moves through it; the extension keeps the host
  and path only (identifiers in the path are replaced, the query string is dropped) plus the code
  of PayPal's generic error page. Nothing is injected into PayPal's pages and their content is
  never read. Without the switch, the extension is not given those URLs at all.
- Captured data is kept in memory (and `chrome.storage.session`, so it survives the service worker
  being stopped) and is dropped when the tab closes or navigates.

## Known limitations

- **Server-side logic is not visible.** You see which endpoints the page calls and when, not what
  the server does with PayPal.
- **Anything that ran before the inspector was enabled is missed** — which is why enabling reloads
  the tab. Turning it off also reloads.
- **Only enabled sites' frames are instrumented.** A checkout in an iframe on another hostname
  (a payments subdomain, say) is not seen until that site is enabled too. The panel notices this:
  when the page embeds visible frames from other sites, the Components and Timeline tabs list
  them with an **Inspect this frame too** button, which asks Chrome for access to that one site
  and reloads the page (and a **Stop inspecting** button to undo it). It also says when a PayPal
  button is on the page but was not seen being created. PayPal's own iframes (the buttons, card
  fields) are never instrumented.
- **Wrapper libraries hide callback sources.** `react-paypal-js` gives the SDK small forwarding
  functions, so the runtime source of `createOrder` is the forwarder. The panel says so and points
  at the likely merchant code from static analysis.
- **Request attribution is partly by timing.** A request made in the synchronous part of a callback
  is certain. One made after an `await` is attributed to the callback that was pending at the time
  (labelled "attributed by timing"); an unrelated request during that window can be picked up. For
  v6, requests started just before `session.start()` or `createInstance()` are attributed the same
  way.
- **Sandbox vs production is inferred.** PayPal documents no client-side indicator. The inspector
  uses the `sb` / `test` client IDs, the v6 script host, and the hosts of the iframes PayPal
  renders. A real client ID is "unknown" until buttons have rendered. Whether a *site* is live is
  judged from its hostname.
- **Order details are only checked when visible**: client-side `actions.order.create` payloads, or
  request/response bodies when **Capture bodies** is on.
- **Static analysis needs readable sources.** Inside DevTools it uses DevTools' own copy of every
  script. Findings are heuristic (name-based), so generic names such as `clientId` can match
  unrelated code. Scripts over 12 MB are skipped. Source maps are used only if the script references
  one and it can be fetched.
- **Timings are one page load, measured with the inspector running.** The time to first button
  and `late-sdk-load` describe the load that was captured: cache state, network and device all
  move them, and they are not field data. The code that added the SDK script is only known when
  it set `script.src` (not `setAttribute("src", …)`), and the stack is the synchronous one, so it
  names the loader function rather than whatever the page was waiting for before calling it.
- **The inspector is detectable by a page that looks for it**: `'paypal' in window` is true before
  the SDK loads (the value is still `undefined`), wrapped functions print as native code, and the
  `src` setter of script elements is wrapped.
  Behaviour is unchanged.
- **A page could feed the panel fake events**, since they travel over `window.postMessage`. They are
  only ever displayed as text.
- **Limits:** 8,000 events per page load; function sources over 30 kB are truncated.
- If **Download** does nothing in your Chrome version (DevTools can block downloads from panels),
  use **Copy**.

## Development

```
npm run typecheck        # tsc
npm test                 # Vitest unit tests
npm run test:e2e         # builds, then Playwright with the unpacked extension in Chromium
npm run test:live        # optional: against the real PayPal SDK (needs network)
npm run serve:fixtures   # fixture pages at http://localhost:4173/
```

First time only: `npx playwright install chromium`.

- **Unit tests** (`tests/unit`): SDK URL parsing, safe serialization, redaction, stack parsing, the
  static extractor, source-map resolution, the model, reports, every lint rule, and the page
  instrumentation run against a hand-made SDK in jsdom.
- **End-to-end tests** (`tests/e2e`): the fixtures in [`test-fixtures/`](test-fixtures/README.md)
  with PayPal's script URLs answered by a local mock SDK. They check what is captured for each
  integration pattern, that pages behave identically with and without the extension, the popup,
  badge, panel and exports, recording and downloading a network log, and the panel inside real
  DevTools.
- The e2e build (`dist-e2e/`) is the same code with `localhost` host permission granted in the
  manifest, because Playwright cannot click Chrome's permission prompt. The prompt itself is the
  one step that is not automated.
- To put your own sandbox credentials into the fixtures, see
  [`test-fixtures/README.md`](test-fixtures/README.md).

### Layout

```
src/
  inject/       page-side core: event bus, traps, function wrapping, fetch/XHR attribution
  content/      isolated-world relay
  background/   service worker: per-tab buffer, site enablement, badge; har-recorder.ts
  har/          network events → HAR 1.2, and HAR redaction
  detectors/    one folder per SDK (see below)
  analysis/     model, lint engine, static extractor, source maps, pretty-printer, reports
  panel/        DevTools panel (Preact)
  popup/        toolbar popup
  shared/       event schema, serializer, redaction, stack parsing
docs/           sdk-surface.md (verified SDK reference), PLAN.md
test-fixtures/  merchant pages, mock SDK, fixture server
```

## Adding another SDK (Braintree, Stripe, …)

A detector has two halves, bundled separately. Use `src/detectors/paypal/` as the model.

1. **Page side** — `src/detectors/<name>/hooks.ts` exports a `DetectorHooks`
   (`src/detectors/types.ts`):
   - `scriptUrlPatterns`: which `<script>` URLs are this SDK; `vendorUrlPatterns`: the vendor's own
     hosts, so the SDK's internal calls are not mistaken for the merchant's.
   - `install(ctx)`: trap the SDK's global with `ctx.trapGlobal(name, onValue)`.
   - In `onValue`, wrap entry points with `ctx.wrapMethod`. For each call emit a `component-create`
     event (`ctx.serialize(config)`, `ctx.captureStack()`), wrap the config's callbacks with
     `ctx.wrapCallback`, and record instance methods with `ctx.recordMethod` (pass
     `ctx.describeTarget(el)` for render targets).
   - Optional `onScript`, `onScriptLoad`, `rescan` for late or re-created globals.

   Register it in `src/detectors/hooks-registry.ts`. The core handles the event bus, network
   attribution, script observation and transparency; hooks only say what to wrap.
2. **Analysis side** — `src/detectors/<name>/index.ts` exports a `Detector`: `staticPatterns` and
   `staticNames` (what to look for in bundles), `vendorScriptPatterns`, `rules` (one file per rule,
   each a `Rule` with `id`, `severity`, `confidence`, `description`, `docs` and a
   `check(ctx) → matches`), and `summarize(model)`. Register it in `src/detectors/registry.ts`.

Two places are still PayPal-specific and would need a small generalisation: the model parses SDK
script URLs with `detectors/paypal/sdk-url.ts`, and the panel's Summary and SDK Load tabs render
PayPal's parameter table directly.
