import type { Rule } from "../../types";
import { duplicateSdkLoad } from "./duplicate-sdk-load";
import { sandboxInProduction } from "./sandbox-in-production";
import { buyerCountryInProduction, debugInProduction } from "./debug-in-production";
import { currencyIntentMismatch } from "./currency-intent-mismatch";
import { clientSideOrder } from "./client-side-order";
import { deprecatedApi } from "./deprecated-api";
import { missingHandlers } from "./missing-handlers";
import { componentNotLoaded } from "./component-not-loaded";
import { fundingDisabled } from "./funding-disabled";
import { payLaterMessaging } from "./paylater-messaging";
import { standaloneEligibility } from "./standalone-eligibility";
import { renderTarget } from "./render-target";
import { hiddenRender } from "./hidden-render";
import { commitMismatch } from "./commit-mismatch";
import { callbackErrors } from "./callback-errors";
import { lateSdkLoad } from "./late-sdk-load";

export const paypalRules: Rule[] = [
  duplicateSdkLoad,
  sandboxInProduction,
  debugInProduction,
  buyerCountryInProduction,
  currencyIntentMismatch,
  clientSideOrder,
  deprecatedApi,
  missingHandlers,
  componentNotLoaded,
  fundingDisabled,
  payLaterMessaging,
  standaloneEligibility,
  renderTarget,
  hiddenRender,
  commitMismatch,
  callbackErrors,
  lateSdkLoad,
];
