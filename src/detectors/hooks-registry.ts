import type { DetectorHooks } from "./types";
import { createPayPalHooks } from "./paypal/hooks";

/** Page-side halves of all detectors. Add new SDKs here. */
export function createAllHooks(): DetectorHooks[] {
  return [createPayPalHooks()];
}
