import { describe, expect, it } from "vitest";
import { describeFrameworks, detectFrameworks } from "../../src/shared/frameworks";

/** A stand-in for a page: globals, selectors that match, and elements with their own properties. */
function page(options: { globals?: Record<string, unknown>; matches?: Record<string, Record<string, string>>; elements?: Record<string, unknown>[] }): Window {
  const { globals = {}, matches = {}, elements = [] } = options;
  return {
    ...globals,
    document: {
      querySelector: (selector: string) => {
        const attrs = matches[selector];
        return attrs ? { getAttribute: (name: string) => attrs[name] ?? null } : null;
      },
      querySelectorAll: () => elements,
    },
  } as unknown as Window;
}

describe("framework detection", () => {
  it("finds nothing on a plain page", () => {
    expect(detectFrameworks(page({ elements: [{ className: "checkout" }] }))).toEqual([]);
  });

  it("finds React from a root in the page, with the version when the page exposes it", () => {
    const root = { "__reactContainer$abc123": {} };
    expect(detectFrameworks(page({ elements: [root] }))).toEqual([{ id: "react", name: "React", source: "a React root in the page" }]);
    const hook = { renderers: new Map([[1, { version: "18.3.1" }]]) };
    expect(detectFrameworks(page({ elements: [root], globals: { __REACT_DEVTOOLS_GLOBAL_HOOK__: hook } }))[0].version).toBe("18.3.1");
  });

  it("finds Next.js on top of React", () => {
    const found = detectFrameworks(page({ globals: { __NEXT_DATA__: {}, next: { version: "14.2.3" } }, elements: [{ "__reactFiber$x": {} }] }));
    expect(found.map((f) => f.id)).toEqual(["next", "react"]);
    expect(describeFrameworks(found)).toBe("Next.js 14.2.3 (React)");
  });

  it("names the base framework even when only the meta-framework showed", () => {
    expect(describeFrameworks(detectFrameworks(page({ globals: { __NUXT__: {} } })))).toBe("Nuxt (Vue)");
  });

  it("finds Vue, Angular and Svelte", () => {
    expect(detectFrameworks(page({ elements: [{ __vue_app__: { version: "3.4.21" } }] }))[0]).toMatchObject({ id: "vue", version: "3.4.21" });
    expect(detectFrameworks(page({ matches: { "[ng-version]": { "ng-version": "17.3.0" } } }))[0]).toMatchObject({ id: "angular", version: "17.3.0" });
    expect(detectFrameworks(page({ elements: [{ className: "btn svelte-1a2b3c" }] }))[0]).toMatchObject({ id: "svelte" });
  });

  it("survives a page whose globals throw", () => {
    const win = page({});
    Object.defineProperty(win, "React", { get: () => { throw new Error("no"); } });
    expect(detectFrameworks(win)).toEqual([]);
  });
});
