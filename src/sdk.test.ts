import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserConfig } from "@flowhawk/schema";
import { createClient, hyperdxOptions, replayThisSession, stripUrl, type HyperDXLike, type StorageLike } from "./core";

const cfg = (o: Partial<BrowserConfig> = {}, replay: Partial<BrowserConfig["replay"]> = {}): BrowserConfig => ({
  hash: "h1",
  enabled: true,
  consoleCapture: true,
  replay: { enabled: true, maskInputs: true, maskText: true, sampleRate: 1, ...replay },
  otlpUrl: "https://otlp.example.com",
  appUrl: "https://app.example.com/",
  poll_interval_s: 60,
  ...o,
});

const mem = (): StorageLike & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};

function fakeHyperdx() {
  const calls: [string, unknown?][] = [];
  const h: HyperDXLike = {
    init: (c) => void calls.push(["init", c]),
    stopSessionRecorder: () => void calls.push(["stop"]),
    resumeSessionRecorder: () => void calls.push(["resume"]),
    setGlobalAttributes: (a) => void calls.push(["attrs", a]),
    addAction: (n) => void calls.push(["action", n]),
    recordException: () => void calls.push(["exception"]),
    attachToReactErrorBoundary: () => {},
    getSessionId: () => "s-1",
  };
  return { h, calls };
}

/** A control plane that serves the given configs in order (the last one repeats). */
function server(...configs: (BrowserConfig | number)[]) {
  const seen: { url: string; auth?: string }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    seen.push({ url, auth: (init?.headers as Record<string, string>)?.authorization });
    const next = configs.length > 1 ? configs.shift()! : configs[0]!;
    if (typeof next === "number") return new Response("{}", { status: next });
    return new Response(JSON.stringify(next), { status: 200 });
  }) as typeof fetch;
  return { f, seen };
}

/** Collects scheduled polls so a test can run them by hand. */
function timers() {
  const queue: (() => void)[] = [];
  return { setTimeout: (fn: () => void) => void queue.push(fn), run: async () => { const fn = queue.shift(); fn?.(); await new Promise((r) => setTimeout(r, 0)); } };
}

test("replay is decided once per browser session", () => {
  const s = mem();
  assert.equal(replayThisSession(0.5, s, () => 0.1), true);
  assert.equal(replayThisSession(0.5, s, () => 0.9), true, "the stored decision wins");
  assert.equal(replayThisSession(0.5, mem(), () => 0.9), false);
  assert.equal(replayThisSession(1, null, () => 0.99), true, "works without storage");
});

test("HyperDX gets the server's masking, endpoint and switches; extra options can't unmask", () => {
  const o = hyperdxOptions(cfg({ consoleCapture: false }, { maskInputs: true, maskText: false }), { service: "web", apiKey: "k", version: "1.2", flow: "checkout", hyperdx: { maskAllInputs: false, blockClass: "secret" } }, "https://shop.example.com", false);
  assert.equal(o.url, "https://otlp.example.com");
  assert.equal(o.apiKey, "k");
  assert.deepEqual([o.maskAllInputs, o.maskAllText, o.disableReplay, o.consoleCapture, o.blockClass], [true, false, true, false, "secret"]);
  const target = (o.tracePropagationTargets as RegExp[])[0]!;
  assert.equal(target.test("https://shop.example.com/api/checkout"), true, "same-origin requests carry traceparent");
  assert.equal(target.test("https://shopXexample.com/"), false);
  assert.deepEqual(o.otelResourceAttributes, { "telemetry.sdk.name": "@flowhawk/browser", "flowhawk.sdk.version": "0.2.0", "service.version": "1.2", "business.flow": "checkout" });
});

test("a click is one span: mousedown and mouseup spans are off unless asked for", () => {
  const events = (hyperdx?: Record<string, unknown>) => {
    const i = hyperdxOptions(cfg(), { service: "web", apiKey: "k", hyperdx }, "https://shop.example.com", false).instrumentations as { interactions: { events: Record<string, boolean> } };
    return i.interactions.events;
  };
  assert.deepEqual(events(), { mousedown: false, mouseup: false });
  assert.deepEqual(events({ instrumentations: { interactions: { events: { mousedown: true } } } }), { mousedown: true, mouseup: false });
  const off = hyperdxOptions(cfg(), { service: "web", apiKey: "k", hyperdx: { instrumentations: { interactions: false, longtask: false } } }, "https://shop.example.com", false);
  assert.deepEqual(off.instrumentations, { interactions: false, longtask: false });
});

test("first visit waits for the config, sends the ingest key, caches it and links sessions to Flowhawk", async () => {
  const { h, calls } = fakeHyperdx();
  const { f, seen } = server(cfg());
  const local = mem();
  const c = createClient({ hyperdx: h, fetch: f, local, session: mem(), origin: "https://shop.example.com", setTimeout: () => {} });
  c.setUser({ id: "u1" });
  await c.init({ service: "web", apiKey: "flowhawk_ingest_x", endpoint: "https://api.example.com/", flow: "checkout" });
  assert.equal(seen[0]!.url, "https://api.example.com/v1/browser/config?service=web&flow=checkout");
  assert.equal(seen[0]!.auth, "Bearer flowhawk_ingest_x");
  assert.deepEqual(calls.map((c) => c[0]), ["init", "attrs"]);
  assert.deepEqual(calls[1]![1], { userId: "u1" }, "attributes set before init are applied");
  assert.ok(local.data.get("flowhawk.config.web.checkout"));
  assert.equal(c.getSessionUrl(), "https://app.example.com/sessions/s-1");
});

test("no config on the first visit: records nothing and never throws", async () => {
  const { h, calls } = fakeHyperdx();
  const c = createClient({ hyperdx: h, fetch: server(401).f, local: mem(), session: mem(), origin: "", setTimeout: () => {} });
  const warned: string[] = [];
  const orig = console.warn;
  console.warn = (m: string) => void warned.push(m);
  try {
    await c.init({ service: "web", apiKey: "bad" });
  } finally {
    console.warn = orig;
  }
  assert.equal(calls.length, 0);
  assert.match(warned[0]!, /ingest key was rejected/);
  c.addAction("x");
  assert.equal(c.getSessionId(), undefined);
});

test("switched off remotely: HyperDX is never started", async () => {
  const { h, calls } = fakeHyperdx();
  const c = createClient({ hyperdx: h, fetch: server(cfg({ enabled: false })).f, local: mem(), session: mem(), origin: "", setTimeout: () => {} });
  await c.init({ service: "web", apiKey: "k" });
  assert.equal(calls.length, 0);
});

test("a cached config starts at once; the remote switch pauses and resumes replay on an open page", async () => {
  const { h, calls } = fakeHyperdx();
  const local = mem();
  local.setItem("flowhawk.config.web.", JSON.stringify(cfg()));
  const t = timers();
  const { f } = server(cfg(), cfg({ hash: "h2" }, { enabled: false }), cfg({ hash: "h3" }));
  const c = createClient({ hyperdx: h, fetch: f, local, session: mem(), origin: "", setTimeout: t.setTimeout });
  await c.init({ service: "web", apiKey: "k" });
  assert.equal(calls[0]![0], "init");
  assert.equal((calls[0]![1] as { disableReplay: boolean }).disableReplay, false);
  await t.run(); // replay turned off for the flow
  assert.deepEqual(calls.map((c) => c[0]), ["init", "stop"]);
  await t.run(); // back on
  assert.deepEqual(calls.map((c) => c[0]), ["init", "stop", "resume"]);
  c.shutdown();
  assert.deepEqual(calls.map((c) => c[0]), ["init", "stop", "resume", "stop"]);
});

test("a session not sampled for replay is never recorded, even when replay is switched back on", async () => {
  const { h, calls } = fakeHyperdx();
  const t = timers();
  const c = createClient({ hyperdx: h, fetch: server(cfg({}, { sampleRate: 0 }), cfg({ hash: "h2" }, { enabled: false }), cfg({ hash: "h3" })).f, local: mem(), session: mem(), origin: "", setTimeout: t.setTimeout });
  await c.init({ service: "web", apiKey: "k" });
  assert.equal((calls[0]![1] as { disableReplay: boolean }).disableReplay, true);
  await t.run();
  await t.run();
  assert.deepEqual(calls.map((c) => c[0]), ["init"]);
});

test("sendFeedback posts the message with the session, page and flow, and never throws", async () => {
  const { h } = fakeHyperdx();
  const posts: { url: string; init?: RequestInit }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    if (url.includes("/v1/browser/feedback")) {
      posts.push({ url, init });
      return new Response(JSON.stringify({ id: "x" }), { status: posts.length === 1 ? 200 : 429 });
    }
    return new Response(JSON.stringify(cfg()), { status: 200 });
  }) as typeof fetch;
  const c = createClient({ hyperdx: h, fetch: f, local: mem(), session: mem(), origin: "", href: () => "https://shop.example.com/cart", setTimeout: () => {} });
  assert.equal(await c.sendFeedback({ message: "too early" }), false, "before init");
  await c.init({ service: "storefront", apiKey: "flowhawk_browser_k", endpoint: "https://api.example.com/", flow: "checkout", version: "2.1.0" });
  assert.equal(await c.sendFeedback({ message: "Coupon field ate my code", email: "cy@example.com" }), true);
  assert.equal(posts[0]!.url, "https://api.example.com/v1/browser/feedback");
  assert.equal((posts[0]!.init!.headers as Record<string, string>).authorization, "Bearer flowhawk_browser_k");
  assert.deepEqual(JSON.parse(String(posts[0]!.init!.body)), {
    service: "storefront", message: "Coupon field ate my code", email: "cy@example.com", flow: "checkout", release: "2.1.0", session: "s-1", url: "https://shop.example.com/cart",
  });
  assert.equal(await c.sendFeedback({ message: "again" }), false, "a refused post resolves to false");
  const broken = createClient({ hyperdx: h, fetch: (async () => { throw new Error("offline"); }) as typeof fetch, local: mem(), session: mem(), origin: "", setTimeout: () => {} });
  await broken.init({ service: "s", apiKey: "k" });
  assert.equal(await broken.sendFeedback({ message: "hi" }), false);
});

test("stripUrl drops the query, the fragment and token-like path segments", () => {
  assert.equal(stripUrl("https://app.example.com/logs?q=ada%40example.com#x"), "https://app.example.com/logs");
  assert.equal(stripUrl("https://api.example.com/api/shared/aB3dEf9hIjKlMnOpQr/view"), "https://api.example.com/api/shared/:id/view");
  assert.equal(stripUrl("/api/traces/4bf92f3577b34da6a3ce929d0e0e4736?minutes=60"), "/api/traces/:id");
  assert.equal(stripUrl("/flows/checkout-and-payment"), "/flows/checkout-and-payment", "plain words stay");
});

test("replay and console capture can be forced off; scrubUrl rewrites request, page load and page URLs", async () => {
  const scrub = (u: string) => u.split("?")[0]!;
  const o = hyperdxOptions(cfg(), { service: "web", apiKey: "k", replay: false, consoleCapture: false, scrubUrl: scrub }, "https://app.example.com", true);
  assert.equal(o.disableReplay, true, "the policy wanted replay; the page said never");
  assert.equal(o.consoleCapture, false);
  const inst = o.instrumentations as Record<string, any>;
  assert.equal(inst.interactions, false, "route changes would carry the old URL");
  const span = { attributes: { "http.url": "https://api.example.com/api/logs?q=secret", "url.full": "https://api.example.com/api/logs?q=secret" } as Record<string, unknown>, setAttribute(k: string, v: string) { this.attributes[k] = v; } };
  inst.fetch.applyCustomAttributesOnSpan(span);
  assert.equal(span.attributes["http.url"], "https://api.example.com/api/logs");
  assert.equal(span.attributes["url.full"], "https://api.example.com/api/logs");
  const page = { attributes: { "http.url": "https://app.example.com/logs?q=secret" } as Record<string, unknown>, setAttribute(k: string, v: string) { this.attributes[k] = v; } };
  inst.document.applyCustomAttributesOnSpan.documentFetch(page);
  assert.equal(page.attributes["http.url"], "https://app.example.com/logs");

  // The page's own URL: set at start and after every navigation, and replay stays off when the policy turns it on.
  const { h, calls } = fakeHyperdx();
  let href = "https://app.example.com/logs?q=one";
  let navigate: () => void = () => {};
  const c = createClient({ hyperdx: h, fetch: server(cfg()).f, local: null, session: null, origin: "https://app.example.com", href: () => href, onNavigate: (fn) => (navigate = fn), setTimeout: timers().setTimeout });
  await c.init({ service: "web", apiKey: "k", replay: false, scrubUrl: scrub });
  href = "https://app.example.com/traces?q=two";
  navigate();
  const attrs = calls.filter(([k]) => k === "attrs").map(([, a]) => (a as Record<string, string>)["location.href"]);
  assert.deepEqual(attrs, ["https://app.example.com/logs", "https://app.example.com/traces"]);
  assert.equal((calls.find(([k]) => k === "init")![1] as { disableReplay: boolean }).disableReplay, true);
  c.shutdown();
});

test("the recorder loads only when the page records, and calls made while it loads are kept", async () => {
  // Collection off: the recorder is never downloaded.
  let loads = 0;
  const { h, calls } = fakeHyperdx();
  const loader = async () => {
    loads++;
    return h;
  };
  const off = createClient({ hyperdx: loader, fetch: server(cfg({ enabled: false })).f, local: mem(), session: mem(), origin: "https://shop.example.com", setTimeout: () => {} });
  off.recordException(new Error("early"));
  await off.init({ service: "web", apiKey: "k" });
  off.addAction("ignored");
  assert.equal(loads, 0);
  assert.deepEqual(calls, []);

  // Collection on: calls from before the recorder loaded reach it once it has, after init.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const on = createClient({ hyperdx: async () => (await gate, loads++, h), fetch: server(cfg()).f, local: mem(), session: mem(), origin: "https://shop.example.com", setTimeout: () => {} });
  const started = on.init({ service: "web", apiKey: "k" });
  on.addAction("clicked pay");
  on.recordException(new Error("early"));
  assert.equal(on.getSessionId(), undefined);
  release();
  await started;
  assert.equal(loads, 1);
  assert.deepEqual(calls.map((c) => c[0]), ["init", "action", "exception"]);
  assert.equal(on.getSessionId(), "s-1");
});

test("a recorder that fails to load leaves the page alone", async () => {
  const warned: string[] = [];
  const orig = console.warn;
  console.warn = (m: string) => void warned.push(m);
  try {
    const c = createClient({ hyperdx: async () => { throw new Error("chunk blocked"); }, fetch: server(cfg()).f, local: mem(), session: mem(), origin: "https://shop.example.com", setTimeout: () => {} });
    await c.init({ service: "web", apiKey: "k" });
    c.addAction("after");
    assert.equal(c.state().started, false);
    assert.match(warned.join("\n"), /recorder didn't load \(chunk blocked\)/);
  } finally {
    console.warn = orig;
  }
});
