import type { Detector } from "./types";
import { paypalDetector } from "./paypal";

/** Analysis-side halves of all detectors. Add new SDKs here (and in hooks-registry.ts). */
export const detectors: Detector[] = [paypalDetector];

export function getDetector(id: string): Detector | undefined {
  return detectors.find((d) => d.id === id);
}
