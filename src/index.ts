// @flowhawk/browser: the Flowhawk browser SDK. Records RUM spans, console logs, errors and session
// replay with the HyperDX browser SDK (MIT), sends them to the workspace with its ingest key, links clicks
// to backend traces with traceparent, and takes masking, sampling and on/off from the flow's collection
// policy on the control plane.
// HyperDX is most of the SDK's weight (about 190 KB gzipped, replay included), so it is a separate chunk: the page
// downloads it after the config says this page records, never when collection is off, and never before the page's
// own code. What the page loads up front is this file and core.ts, a few KB.
import { createClient, type HyperDXLike, type StorageLike } from "./core";

export { DEFAULT_ENDPOINT, SDK_VERSION, stripUrl, type InitOptions } from "./core";

const storage = (get: () => Storage): StorageLike | null => {
  try {
    return get();
  } catch {
    return null; // blocked (privacy mode, sandboxed iframe)
  }
};

const client = createClient({
  hyperdx: () => import("@hyperdx/browser").then((m) => m.default as unknown as HyperDXLike),
  fetch: (...a) => fetch(...a),
  local: storage(() => localStorage),
  session: storage(() => sessionStorage),
  origin: typeof location === "undefined" ? "" : location.origin,
  href: () => (typeof location === "undefined" ? "" : location.href),
  isHidden: () => typeof document !== "undefined" && document.hidden,
  onNavigate: (fn) => {
    if (typeof window === "undefined") return;
    // pushState and replaceState have no event: wrap them, after the router's own.
    for (const name of ["pushState", "replaceState"] as const) {
      const orig = history[name].bind(history);
      history[name] = (...args: Parameters<History["pushState"]>) => {
        orig(...args);
        fn();
      };
    }
    window.addEventListener("popstate", fn);
    window.addEventListener("hashchange", fn);
  },
});

export const { init, setUser, setAttributes, addAction, recordException, attachToReactErrorBoundary, getSessionId, getSessionUrl, sendFeedback, shutdown } = client;
export default client;
