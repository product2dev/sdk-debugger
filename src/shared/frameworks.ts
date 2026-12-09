/**
 * Works out which front-end framework a page is built with, from the marks frameworks leave on the
 * window and the DOM. Read-only: it looks at globals, attributes and element properties, and never
 * calls into the page.
 */

export interface FrameworkInfo {
  /** Stable name: `react`, `next`, `vue`… */
  id: string;
  /** Name to show, e.g. `Next.js`. */
  name: string;
  version?: string;
  /** The framework this one is built on, e.g. `react` for Next.js. */
  base?: string;
  /** What gave it away, e.g. `window.__NEXT_DATA__`. */
  source: string;
}

/** How many elements are checked for framework properties; keeps the scan cheap on large pages. */
const MAX_ELEMENTS = 400;

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length < 40 ? value : undefined;
}

function read(object: unknown, ...path: string[]): unknown {
  let value = object;
  for (const key of path) {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
    try {
      value = (value as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  }
  return value;
}

export function detectFrameworks(win: Window): FrameworkInfo[] {
  const w = win as unknown as Record<string, unknown>;
  const doc = win.document;
  const found = new Map<string, FrameworkInfo>();
  const add = (info: FrameworkInfo) => {
    const existing = found.get(info.id);
    if (!existing) found.set(info.id, info);
    else existing.version ??= info.version;
  };
  const has = (selector: string): boolean => {
    try {
      return doc.querySelector(selector) !== null;
    } catch {
      return false;
    }
  };
  const global = (name: string): unknown => {
    try {
      return w[name];
    } catch {
      return undefined;
    }
  };

  // --- Built on React -------------------------------------------------------------------------
  if (global("__NEXT_DATA__") !== undefined) add({ id: "next", name: "Next.js", base: "react", version: str(read(global("next"), "version")), source: "window.__NEXT_DATA__" });
  else if (global("__next_f") !== undefined) add({ id: "next", name: "Next.js", base: "react", version: str(read(global("next"), "version")), source: "window.__next_f (App Router)" });
  else if (has('script[src*="/_next/static/"]')) add({ id: "next", name: "Next.js", base: "react", version: str(read(global("next"), "version")), source: "scripts under /_next/static/" });
  if (has("#___gatsby")) add({ id: "gatsby", name: "Gatsby", base: "react", source: "the #___gatsby element" });
  if (global("__remixContext") !== undefined) add({ id: "remix", name: "Remix", base: "react", source: "window.__remixContext" });

  // --- Built on Vue ---------------------------------------------------------------------------
  if (global("__NUXT__") !== undefined || global("useNuxtApp") !== undefined) add({ id: "nuxt", name: "Nuxt", base: "vue", source: "window.__NUXT__" });
  else if (has("#__nuxt")) add({ id: "nuxt", name: "Nuxt", base: "vue", source: "the #__nuxt element" });

  // --- Built on Svelte ------------------------------------------------------------------------
  if (has("[data-sveltekit-preload-data], [data-sveltekit-hydrate]")) add({ id: "sveltekit", name: "SvelteKit", base: "svelte", source: "data-sveltekit attributes" });

  // --- Frameworks -----------------------------------------------------------------------------
  const reactGlobal = str(read(global("React"), "version"));
  if (reactGlobal) add({ id: "react", name: "React", version: reactGlobal, source: "window.React" });
  if (has("[data-reactroot]")) add({ id: "react", name: "React", source: "a data-reactroot attribute" });

  if (global("__VUE__") !== undefined) add({ id: "vue", name: "Vue", version: str(read(global("Vue"), "version")), source: "window.__VUE__" });
  else if (str(read(global("Vue"), "version"))) add({ id: "vue", name: "Vue", version: str(read(global("Vue"), "version")), source: "window.Vue" });
  if (has("[data-v-app]")) add({ id: "vue", name: "Vue", source: "a data-v-app attribute" });

  try {
    const ng = doc.querySelector("[ng-version]");
    if (ng) add({ id: "angular", name: "Angular", version: str(ng.getAttribute("ng-version")), source: "an ng-version attribute" });
  } catch {
    /* ignore */
  }
  const angularJs = str(read(global("angular"), "version", "full"));
  if (angularJs) add({ id: "angularjs", name: "AngularJS", version: angularJs, source: "window.angular" });

  if (has("astro-island")) add({ id: "astro", name: "Astro", source: "an astro-island element" });
  if (global("Alpine") !== undefined) add({ id: "alpine", name: "Alpine.js", version: str(read(global("Alpine"), "version")), source: "window.Alpine" });
  if (global("Ember") !== undefined) add({ id: "ember", name: "Ember", version: str(read(global("Ember"), "VERSION")), source: "window.Ember" });

  // --- Properties frameworks put on the elements they render into ------------------------------
  try {
    const elements = doc.querySelectorAll("body, body *");
    const limit = Math.min(elements.length, MAX_ELEMENTS);
    for (let i = 0; i < limit; i++) {
      const el = elements[i] as unknown as Record<string, unknown>;
      for (const key of Object.keys(el)) {
        if (key.startsWith("__reactContainer$") || key.startsWith("__reactFiber$") || key === "_reactRootContainer") {
          add({ id: "react", name: "React", source: "a React root in the page" });
        } else if (key === "__vue_app__") {
          add({ id: "vue", name: "Vue", version: str(read(el, "__vue_app__", "version")), source: "a Vue app mounted in the page" });
        } else if (key === "__vue__") {
          add({ id: "vue", name: "Vue", source: "a Vue 2 instance in the page" });
        } else if (key === "__svelte_meta") {
          add({ id: "svelte", name: "Svelte", source: "a Svelte component in the page" });
        }
      }
      if (!found.has("svelte")) {
        const cls = read(el, "className");
        if (typeof cls === "string" && /(^|\s)svelte-[a-z0-9]{5,}(\s|$)/.test(cls)) add({ id: "svelte", name: "Svelte", source: "svelte-… class names" });
      }
    }
  } catch {
    /* ignore */
  }

  // React's version, when the page does not expose React itself, from what it registers for DevTools.
  const react = found.get("react");
  if (react && !react.version) {
    try {
      const renderers = read(global("__REACT_DEVTOOLS_GLOBAL_HOOK__"), "renderers");
      if (renderers instanceof Map) for (const r of renderers.values()) react.version ??= str(read(r, "version"));
    } catch {
      /* ignore */
    }
  }

  return [...found.values()];
}

/**
 * How to name the page's framework in one phrase: `Next.js 14.2.3 (React 18.3.1)`, `React`,
 * `Vue 3.4.0 + Alpine.js`. Empty when nothing was detected.
 */
export function describeFrameworks(frameworks: FrameworkInfo[]): string {
  const label = (f: FrameworkInfo) => (f.version ? `${f.name} ${f.version}` : f.name);
  const bases = new Set(frameworks.map((f) => f.base).filter(Boolean));
  return frameworks
    .filter((f) => !bases.has(f.id))
    .map((f) => {
      const base = f.base ? frameworks.find((b) => b.id === f.base) : undefined;
      const baseName = base ? label(base) : f.base ? f.base[0].toUpperCase() + f.base.slice(1) : undefined;
      return baseName ? `${label(f)} (${baseName})` : label(f);
    })
    .join(" + ");
}
