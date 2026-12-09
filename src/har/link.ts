import type { StoredEvent } from "../shared/events";
import type { Har, HarCallbackLink, HarEntry } from "./build";

/**
 * Marks the requests in a HAR that the page made from inside a PayPal callback (`createOrder`,
 * `onApprove`…), so a reader of the network log can tell which callback sent what. The inspector
 * and the recorder see the same request separately; they are paired by method, URL and start time.
 */

/** The two clocks are the same machine's, but a request can sit in a queue before it is sent. */
const MAX_GAP_MS = 5000;

const withoutHash = (url: string): string => url.split("#")[0];

/**
 * `pages` is the inspector's events for each page of the recording, in order. Returns how many
 * requests were linked. Safe to call again: earlier links are replaced.
 */
export function linkHarToCallbacks(har: Har, pages: StoredEvent[][]): number {
  const byRequest = new Map<string, { entry: HarEntry; t: number; taken: boolean }[]>();
  for (const entry of har.log.entries) {
    delete entry._paypalInspector;
    const t = Date.parse(entry.startedDateTime);
    if (Number.isNaN(t)) continue;
    const key = `${entry.request.method} ${withoutHash(entry.request.url)}`;
    const list = byRequest.get(key);
    if (list) list.push({ entry, t, taken: false });
    else byRequest.set(key, [{ entry, t, taken: false }]);
  }

  let linked = 0;
  pages.forEach((events, pageIndex) => {
    for (const event of events) {
      if (event.type !== "network" || event.phase !== "start" || !event.callback) continue;
      let best: { entry: HarEntry; t: number; taken: boolean } | undefined;
      for (const candidate of byRequest.get(`${event.method} ${withoutHash(event.url)}`) ?? []) {
        if (candidate.taken) continue;
        const gap = Math.abs(candidate.t - event.t);
        if (gap <= MAX_GAP_MS && (!best || gap < Math.abs(best.t - event.t))) best = candidate;
      }
      if (!best) continue;
      best.taken = true;
      const link: HarCallbackLink = {
        callback: event.callback,
        attribution: event.attribution,
        page: pageIndex + 1,
      };
      if (event.componentId !== undefined) link.component = `${event.frameId}:${event.componentId}`;
      if (event.invocationId !== undefined) link.invocationId = event.invocationId;
      best.entry._paypalInspector = link;
      linked++;
    }
  });
  return linked;
}
