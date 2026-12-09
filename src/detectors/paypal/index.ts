import type { Detector } from "../types";
import { SDK_SCRIPT_PATTERNS } from "./sdk-url";
import { paypalStaticNames, paypalStaticPatterns } from "./static-patterns";
import { paypalRules } from "./rules";
import { describePayPal, summarizePayPal } from "./summary";

/** Analysis-side half of the PayPal detector. The page-side half is `hooks.ts`. */
export const paypalDetector: Detector = {
  id: "paypal",
  name: "PayPal",
  scriptUrlPatterns: SDK_SCRIPT_PATTERNS,
  vendorScriptPatterns: [
    /^https?:\/\/(?:[\w-]+\.)*paypal\.com\//i,
    /^https?:\/\/(?:[\w-]+\.)*paypalobjects\.com\//i,
  ],
  staticPatterns: paypalStaticPatterns,
  staticNames: paypalStaticNames,
  rules: paypalRules,
  summarize: summarizePayPal,
  describe: describePayPal,
};
