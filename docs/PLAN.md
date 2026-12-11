# Implementation plan — PayPal Integration Inspector

## Shape

```
src/
  shared/      events.ts (event schema) · serialize.ts (safe serializer) · redact.ts · stack.ts
  detectors/
    types.ts            Detector + DetectorHooks interfaces
    registry.ts         analysis-side registry      hooks-registry.ts  MAIN-world registry
    paypal/
      hooks.ts          MAIN-world instrumentation (v5 + v6)
      sdk-url.ts        SDK URL / data-* parsing and param descriptions
      static-patterns.ts
      summary.ts        plain-English description
      rules/*.ts        one lint rule per file
  inject/      main.ts + core.ts — MAIN world, document_start: event bus, global traps,
               callback wrapping, fetch/XHR attribution, script observer
  content/     relay.ts — ISOLATED world: postMessage → chrome.runtime
  background/  sw.ts — per-tab buffer, registration of content scripts, badge
               har-recorder.ts — chrome.debugger recording behind the popup's network-log button
  har/         build.ts (protocol events → HAR 1.2) · redact.ts
  analysis/    model.ts (events → model) · lint.ts · static.ts (acorn) · sourcemap.ts ·
               pretty.ts (Prettier) · report.ts (Markdown / JSON)
  devtools/    devtools.html/ts — creates the "PayPal" panel
  panel/       Preact UI: Summary · SDK Load · Components · Timeline · Code · Issues
  popup/       enable toggle, status
test-fixtures/ readable sources → terser-minified bundles (+ source maps for some), mock SDK
tests/unit     Vitest        tests/e2e  Playwright with the unpacked extension
```

## Data flow

MAIN-world script → `window.postMessage` (batched) → ISOLATED relay → `chrome.runtime.sendMessage`
→ service worker (buffers per tab, persists to `chrome.storage.session`, sets badge)
→ `chrome.runtime.connect` port → panel. The panel gets the whole buffer on connect, so events
captured before it opened are not lost. The buffer resets on each top-frame navigation.

## Instrumentation decisions

- **Trap** `window.paypal` (accessor property) plus a capture-phase `load` listener that
  re-instruments after every SDK script runs. The second part is needed because the v5 SDK
  `delete`s the namespace when it reloads, and because the v6 core logs a "Namespace conflict"
  warning if a custom namespace already exists on `window` — so custom namespaces on v6 are
  instrumented on load rather than pre-trapped.
- Entry points are wrapped with **function `Proxy`s** (apply/construct traps): `this`, statics,
  `name`, `length` and thrown errors pass through untouched. Instances are instrumented in place
  so object identity is preserved.
- Promises handed back to the merchant are observed through a derived promise that re-throws, so
  an unhandled rejection is still reported exactly as before.
- Callbacks: wrapped to log invocation, args, result / rejection and duration. `actions.order.*`
  calls are recorded so the order payload (currency, intent, `user_action`) is visible.
- Network: `fetch` / XHR calls are attributed to a callback when they start during its synchronous
  part (high confidence) or while its promise is pending (heuristic). For v6, requests started
  just before `session.start()` are adopted as the order promise. Method, URL, status, timing
  only; bodies only when the option is on.
- v6 instances: every method starting with `create` is treated as a session factory.
- Performance: the page's load milestones come from Navigation Timing and paint observers, stamped
  with the time they happened and held back until an SDK is seen (a page without one sends
  nothing). The stack of whoever added an SDK script is taken in a wrapped `HTMLScriptElement`
  `src` setter, which only looks at addresses that belong to a detector.

## Analysis

- `model.ts` folds the event log into SDK loads, components, callback invocations and a timeline.
- Lint rules are pure functions over the model (plus static findings when available), so the same
  engine runs in the service worker (badge) and the panel.
- Static analysis runs in the panel: sources via `chrome.devtools.inspectedWindow.getResources`
  (fetch fallback), acorn → acorn-loose, enclosing function/object extraction, Prettier for
  display, `source-map` for original locations, and runtime call sites linked to findings by
  position.

## Privacy

Read-only; no network calls of its own other than re-fetching the page's scripts and source maps.
Card numbers / CVVs are dropped at capture time. Tokens and PII are redacted in the UI and
exports unless "show raw" is on.

## Testing

- Unit (Vitest): URL parsing, serializer, redaction, stack parsing, model, static extractor,
  source-map resolution, every lint rule.
- E2E (Playwright, Chromium with the unpacked extension): fixtures served locally with a mock SDK
  routed in place of paypal.com, asserting captured configs, callback sources, call sites, lint
  results, the panel UI, and that page behaviour is identical with and without the extension.
  The e2e build differs from `dist/` only by granting `localhost` host permission up front,
  because Playwright cannot click Chrome's permission prompt.

## Order of work

1. Build scaffold, shared serializer/redaction, event schema
2. MAIN-world core + PayPal hooks, relay, service worker
3. Model, SDK URL parsing, lint rules, summary
4. Static analysis + source maps
5. Panel, popup, export
6. Fixtures, unit tests, e2e tests, README
