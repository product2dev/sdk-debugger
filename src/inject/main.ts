import { startInstrumentation } from "./core";
import { createAllHooks } from "../detectors/hooks-registry";

// Runs in the page's MAIN world at document_start, only on sites the user has enabled.
try {
  startInstrumentation(createAllHooks());
} catch {
  /* never break the page */
}
