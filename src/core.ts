// The browser SDK's logic, free of globals so it runs under node:test: fetch the flow's browser config
// from the control plane, start HyperDX with it, and keep applying the remote switches while the page
// is open. index.ts wires in the real HyperDX, fetch and storage.
import type { BrowserConfig, BrowserFeedback } from "@flowhawk/schema";

export const SDK_VERSION = "0.2.0";
/** The control plane the SDK asks for its config; hosted workspaces pass their own `endpoint`. */
export const DEFAULT_ENDPOINT = "http://localhost:4000";

export type InitOptions = {
  /** Service name on RUM spans, logs and sessions, e.g. "storefront". */
  service: string;
  /** Workspace ingest key (Settings > API keys). Local dev mode accepts any value. */
  apiKey: string;
  /** Flowhawk API URL. Default http://localhost:4000. */
  endpoint?: string;
  /** Flow whose collection policy applies; default the flow named like the service, else the default policy. */
  flow?: string;
  version?: string;
  environment?: string;
  /** Requests that get a traceparent header, which links a click to its backend trace. Default: same origin. */
  tracePropagationTargets?: (string | RegExp)[];
  /** OTLP endpoint override; normally the control plane says where to send. */
  otlpUrl?: string;
  /** How long the first page load waits for a config (later loads use the cached one at once). Default 2000. */
  configTimeoutMs?: number;
  /** Extra HyperDX options (blockClass, maskClass, ignoreUrls...). Masking and the remote switches always win. */
  hyperdx?: Record<string, unknown>;
  /**
   * false: never record session replay or console lines, whatever the collection policy says (pages that show other
   * people's data). Default: the policy decides.
   */
  replay?: boolean;
  consoleCapture?: boolean;
  /**
   * Rewrites every URL the SDK records: requests' `http.url` and `url.full`, the page load's, and `location.href` on
   * each span (kept current as the page navigates). Use it to drop query strings or tokens in paths; see `stripUrl`.
   * Route-change spans carry the previous URL unrewritten, so with this set they are off.
   */
  scrubUrl?: (url: string) => string;
};

/**
 * A URL without its query string and fragment, and with path segments that look like tokens (16 or more characters
 * mixing letters and digits) as `:id`. For `scrubUrl`. Pure.
 */
export function stripUrl(url: string): string {
  const clean = url.split("#")[0]!.split("?")[0]!;
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/]*)?(.*)$/i.exec(clean)!;
  const path = m[2]!.split("/").map((seg) => (seg.length >= 16 && /\d/.test(seg) && /[a-z]/i.test(seg) ? ":id" : seg)).join("/");
  return `${m[1] ?? ""}${path}`;
}

/** Rewrites a span's URL attributes in place (the instrumentations' applyCustomAttributesOnSpan hooks). */
function scrubSpanUrls(span: unknown, scrub: (url: string) => string): void {
  const s = span as { attributes?: Record<string, unknown>; setAttribute?: (k: string, v: string) => void };
  for (const key of ["http.url", "url.full"]) {
    const v = s.attributes?.[key];
    if (typeof v === "string") s.setAttribute?.(key, scrub(v));
  }
}

/** The part of the HyperDX browser SDK we drive. */
export type HyperDXLike = {
  init(config: Record<string, unknown>): void;
  stopSessionRecorder(): void;
  resumeSessionRecorder(): void;
  setGlobalAttributes(attrs: Record<string, string>): void;
  addAction(name: string, attrs?: Record<string, string | number | boolean>): void;
  recordException(error: unknown, attrs?: Record<string, string | number | boolean>): void;
  attachToReactErrorBoundary(boundary: unknown): void;
  getSessionId(): string | undefined;
};

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

export type Deps = {
  /**
   * The HyperDX SDK, or a loader for it. With a loader (index.ts) the page downloads it only once the config says
   * this page records, and off the page's critical path: the SDK's own code is a few KB.
   */
  hyperdx: HyperDXLike | (() => Promise<HyperDXLike>);
  fetch: typeof fetch;
  /** localStorage: the last config, so later page loads start without waiting. */
  local: StorageLike | null;
  /** sessionStorage: one replay decision per browser session. */
  session: StorageLike | null;
  origin: string;
  /** The page's URL, sent with feedback. */
  href?: () => string;
  random?: () => number;
  /** Calls `fn` after every navigation (history changes, back and forward), for scrubUrl's location.href. */
  onNavigate?: (fn: () => void) => void;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  isHidden?: () => boolean;
};

const warn = (text: string) => console.warn(`[flowhawk-browser] ${text}`);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Keeps a session recorded whole or not at all: the decision is made once per browser session. */
export function replayThisSession(rate: number, session: StorageLike | null, random: () => number = Math.random): boolean {
  try {
    let v = session?.getItem("flowhawk.replay") ?? null;
    if (v === null) {
      v = random() < rate ? "1" : "0";
      session?.setItem("flowhawk.replay", v);
    }
    return v === "1";
  } catch {
    return random() < rate;
  }
}

/** HyperDX options from our config. Masking and the switches come from the server and override `extra`. */
export function hyperdxOptions(cfg: BrowserConfig, opts: InitOptions, origin: string, recordReplay: boolean): Record<string, unknown> {
  const resource: Record<string, string> = { "telemetry.sdk.name": "@flowhawk/browser", "flowhawk.sdk.version": SDK_VERSION };
  if (opts.version) resource["service.version"] = opts.version;
  if (opts.environment) resource["deployment.environment.name"] = opts.environment;
  if (opts.flow) resource["business.flow"] = opts.flow;
  return {
    ...opts.hyperdx,
    url: opts.otlpUrl ?? cfg.otlpUrl,
    apiKey: opts.apiKey,
    service: opts.service,
    tracePropagationTargets: opts.tracePropagationTargets ?? [new RegExp(`^${escapeRe(origin)}`)],
    consoleCapture: opts.consoleCapture === false ? false : cfg.consoleCapture,
    advancedNetworkCapture: false,
    disableReplay: !recordReplay || opts.replay === false,
    maskAllInputs: cfg.replay.maskInputs,
    maskAllText: cfg.replay.maskText,
    otelResourceAttributes: { ...(opts.hyperdx?.otelResourceAttributes as Record<string, string> | undefined), ...resource },
    instrumentations: withScrub(instrumentations(opts.hyperdx?.instrumentations as Record<string, unknown> | undefined), opts.scrubUrl),
  };
}

/** With scrubUrl: requests' and the page load's URLs are rewritten, and route changes (which keep the old URL) are off. */
function withScrub(inst: Record<string, unknown>, scrub: ((url: string) => string) | undefined): Record<string, unknown> {
  if (!scrub) return inst;
  const hook = (span: unknown) => scrubSpanUrls(span, scrub);
  const request = (key: string) => {
    const own = inst[key];
    if (own === false) return false;
    const conf = typeof own === "object" && own ? (own as { applyCustomAttributesOnSpan?: (...a: unknown[]) => void }) : {};
    return { ...conf, applyCustomAttributesOnSpan: (span: unknown, ...rest: unknown[]) => (conf.applyCustomAttributesOnSpan?.(span, ...rest), hook(span)) };
  };
  const doc = inst.document;
  return {
    ...inst,
    fetch: request("fetch"),
    xhr: request("xhr"),
    document: doc === false ? false : { ...(typeof doc === "object" && doc ? doc : {}), applyCustomAttributesOnSpan: { documentLoad: hook, documentFetch: hook, resourceFetch: hook } },
    interactions: false,
  };
}

/**
 * HyperDX records every mousedown and mouseup as its own span next to the click. They add nothing a click doesn't
 * say, so they are off unless `hyperdx.instrumentations.interactions.events` turns them back on.
 */
function instrumentations(extra: Record<string, unknown> | undefined): Record<string, unknown> {
  const own = extra?.interactions;
  if (own === false) return { ...extra };
  const conf = typeof own === "object" && own ? (own as { events?: Record<string, boolean> }) : {};
  return { ...extra, interactions: { ...conf, events: { mousedown: false, mouseup: false, ...conf.events } } };
}

export function createClient(deps: Deps) {
  const random = deps.random ?? Math.random;
  const later = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  let opts: InitOptions | null = null;
  let current: BrowserConfig | null = null;
  let started = false;
  /** Replay was set up at init, so the recorder can be paused and resumed. */
  let recorder = false;
  let recording = false;
  let stopped = false;
  let pendingAttrs: Record<string, string> = {};
  /** The loaded HyperDX SDK; null until the config says to record and it has loaded. */
  let hx: HyperDXLike | null = null;
  /** Actions and exceptions from before HyperDX loaded, sent once it has (a few, so a loop can't grow it). */
  let queued: ((h: HyperDXLike) => void)[] = [];
  const later$ = (fn: (h: HyperDXLike) => void) => {
    if (hx && started) fn(hx);
    else if (opts && !stopped && current?.enabled !== false && queued.length < 50) queued.push(fn);
  };

  const cacheKey = () => `flowhawk.config.${opts!.service}.${opts!.flow ?? ""}`;
  const readCache = (): BrowserConfig | null => {
    try {
      const raw = deps.local?.getItem(cacheKey());
      return raw ? (JSON.parse(raw) as BrowserConfig) : null;
    } catch {
      return null;
    }
  };
  const writeCache = (cfg: BrowserConfig) => {
    try {
      deps.local?.setItem(cacheKey(), JSON.stringify(cfg));
    } catch {
      /* storage full or blocked: the next load fetches again */
    }
  };

  async function fetchConfig(timeoutMs: number): Promise<BrowserConfig> {
    const o = opts!;
    const base = (o.endpoint ?? DEFAULT_ENDPOINT).replace(/\/$/, "");
    const qs = new URLSearchParams({ service: o.service, ...(o.flow ? { flow: o.flow } : {}) });
    const res = await deps.fetch(`${base}/v1/browser/config?${qs}`, { headers: { authorization: `Bearer ${o.apiKey}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 401) throw new Error("the ingest key was rejected: create one in Settings > API keys");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const cfg = (await res.json()) as BrowserConfig;
    writeCache(cfg);
    return cfg;
  }

  /** Remote switches that apply to an open page; the rest (masking, console capture) on the next load. */
  function apply(cfg: BrowserConfig): void {
    current = cfg;
    if (!recorder) return;
    const want = cfg.enabled && cfg.replay.enabled && opts?.replay !== false;
    if (want === recording) return;
    try {
      if (want) hx!.resumeSessionRecorder();
      else hx!.stopSessionRecorder();
      recording = want;
    } catch (e) {
      warn(`could not ${want ? "resume" : "stop"} the session recorder: ${(e as Error).message}`);
    }
  }

  async function load(): Promise<HyperDXLike | null> {
    if (typeof deps.hyperdx !== "function") return deps.hyperdx;
    try {
      return await deps.hyperdx();
    } catch (e) {
      warn(`not recording: the recorder didn't load (${(e as Error).message})`);
      return null;
    }
  }

  async function start(cfg: BrowserConfig): Promise<void> {
    current = cfg;
    if (!cfg.enabled) {
      queued = [];
      return; // switched off remotely: record nothing on this page, and don't download the recorder
    }
    const loaded = await load();
    // A newer config may have arrived while it loaded.
    cfg = current ?? cfg;
    if (!loaded || stopped || !cfg.enabled) {
      queued = [];
      return;
    }
    hx = loaded;
    recorder = opts!.replay !== false && cfg.replay.enabled && replayThisSession(cfg.replay.sampleRate, deps.session, random);
    recording = recorder;
    hx.init(hyperdxOptions(cfg, opts!, deps.origin, recorder));
    started = true;
    // location.href on every span is the SDK's own (set as each span starts); a global attribute of the same name wins.
    if (opts!.scrubUrl && deps.href) {
      const scrub = opts!.scrubUrl;
      const h = hx;
      const update = () => h.setGlobalAttributes({ "location.href": scrub(deps.href!()) });
      update();
      deps.onNavigate?.(update);
    }
    if (Object.keys(pendingAttrs).length) hx.setGlobalAttributes(pendingAttrs);
    for (const fn of queued.splice(0)) {
      try {
        fn(hx);
      } catch {
        /* one bad call must not stop the rest */
      }
    }
  }

  function poll(): void {
    if (stopped || !current) return;
    later(async () => {
      if (stopped) return;
      if (!deps.isHidden?.()) {
        try {
          const cfg = await fetchConfig(5000);
          if (cfg.hash !== current?.hash) apply(cfg);
        } catch {
          /* keep the current config; try again on the next tick */
        }
      }
      poll();
    }, Math.max(15, current.poll_interval_s) * 1000);
  }

  return {
    /**
     * Starts the SDK. With a cached config it starts at once and refreshes in the background; on the
     * first visit it waits for the control plane, and records nothing if that can't be reached.
     * Never throws into the page.
     */
    async init(options: InitOptions): Promise<void> {
      if (opts) return warn("init was called twice; the first call wins");
      opts = options;
      try {
        const cached = readCache();
        if (cached) {
          await start(cached);
          void fetchConfig(options.configTimeoutMs ?? 2000).then((cfg) => cfg.hash !== cached.hash && apply(cfg), () => {});
        } else {
          await start(await fetchConfig(options.configTimeoutMs ?? 2000));
        }
        poll();
      } catch (e) {
        warn(`not recording: no config from ${options.endpoint ?? DEFAULT_ENDPOINT} (${(e as Error).message})`);
      }
    },
    /** Who is using the page; shown on the session and searchable. */
    setUser(user: { id?: string; email?: string; name?: string; teamId?: string; teamName?: string }): void {
      const attrs: Record<string, string> = {};
      if (user.id) attrs.userId = user.id;
      if (user.email) attrs.userEmail = user.email;
      if (user.name) attrs.userName = user.name;
      if (user.teamId) attrs.teamId = user.teamId;
      if (user.teamName) attrs.teamName = user.teamName;
      pendingAttrs = { ...pendingAttrs, ...attrs };
      if (started) hx!.setGlobalAttributes(attrs);
    },
    setAttributes(attrs: Record<string, string>): void {
      pendingAttrs = { ...pendingAttrs, ...attrs };
      if (started) hx!.setGlobalAttributes(attrs);
    },
    addAction(name: string, attrs?: Record<string, string | number | boolean>): void {
      later$((h) => h.addAction(name, attrs));
    },
    recordException(error: unknown, attrs?: Record<string, string | number | boolean>): void {
      later$((h) => h.recordException(error, attrs));
    },
    attachToReactErrorBoundary(boundary: unknown): void {
      later$((h) => h.attachToReactErrorBoundary(boundary));
    },
    getSessionId(): string | undefined {
      return started ? hx!.getSessionId() : undefined;
    },
    /** Link to this session in Flowhawk (for support tickets and error reports). */
    getSessionUrl(): string | undefined {
      const id = started ? hx!.getSessionId() : undefined;
      return id && current ? `${current.appUrl.replace(/\/$/, "")}/sessions/${encodeURIComponent(id)}` : undefined;
    },
    /**
     * Sends what a user wrote in your feedback form, with this session (for its replay), the page and the flow.
     * Shows up under Issues > User feedback, next to the issue of an error in the same trace. Resolves to false
     * when it couldn't be sent; never throws.
     */
    async sendFeedback(f: { message: string; name?: string; email?: string; traceId?: string }): Promise<boolean> {
      if (!opts) {
        warn("sendFeedback was called before init");
        return false;
      }
      try {
        const body: BrowserFeedback = {
          service: opts.service, message: f.message, name: f.name, email: f.email, traceId: f.traceId, flow: opts.flow, release: opts.version, environment: opts.environment,
          session: started ? hx!.getSessionId() : undefined, url: deps.href?.(),
        };
        const res = await deps.fetch(`${(opts.endpoint ?? DEFAULT_ENDPOINT).replace(/\/$/, "")}/v1/browser/feedback`, {
          method: "POST",
          headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) warn(`feedback not sent: ${res.status}`);
        return res.ok;
      } catch (e) {
        warn(`feedback not sent: ${(e as Error).message}`);
        return false;
      }
    },
    /** Stops checking for config and pauses replay. */
    shutdown(): void {
      stopped = true;
      if (recording) apply({ ...current!, enabled: false });
    },
    /** For tests and debugging. */
    state: () => ({ started, recorder, recording, config: current }),
  };
}
