import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSourceMaps, uploadSourceMaps } from "./sourcemaps";
import { flowhawkSourceMaps } from "./vite";

const MAP = JSON.stringify({ version: 3, sources: ["src/a.ts"], names: [], mappings: "AAAA" });

async function build(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tf-maps-"));
  await mkdir(join(dir, "assets"));
  await writeFile(join(dir, "assets", "index-4f2a.js"), "x()");
  await writeFile(join(dir, "assets", "index-4f2a.js.map"), MAP);
  await writeFile(join(dir, "assets", "vendor-9c1b.mjs.map"), MAP);
  await writeFile(join(dir, "assets", "style.css.map"), MAP);
  return dir;
}

test("maps are found next to their scripts and get the URL the script is served at", async () => {
  const dir = await build();
  assert.deepEqual((await findSourceMaps(dir)).map((m) => m.url), ["~/assets/index-4f2a.js", "~/assets/vendor-9c1b.mjs"]);
  assert.deepEqual((await findSourceMaps(dir, "https://cdn.example.com/shop/")).map((m) => m.url)[0], "https://cdn.example.com/shop/assets/index-4f2a.js");
});

test("upload sends service, release and the maps with the upload key, then removes the maps", async () => {
  const dir = await build();
  const sent: { url: string; auth?: string; body: { service: string; release: string; files: { url: string; map: string }[] } }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push({ url, auth: (init.headers as Record<string, string>).authorization, body });
    return new Response(JSON.stringify({ uploaded: body.files.map((f: { url: string }) => ({ id: "smap_1", url: f.url })), errors: [] }), { status: 201 });
  }) as typeof fetch;
  const r = await uploadSourceMaps({ dir, service: "storefront", release: "1.4.0", apiKey: "flowhawk_upload_x", endpoint: "https://api.example.com/", deleteAfterUpload: true, fetch: fakeFetch });
  assert.equal(r.found, 2);
  assert.equal(r.uploaded.length, 2);
  assert.equal(sent[0]!.url, "https://api.example.com/v1/sourcemaps");
  assert.equal(sent[0]!.auth, "Bearer flowhawk_upload_x");
  assert.equal(sent[0]!.body.release, "1.4.0");
  assert.equal(sent[0]!.body.files[0]!.map, MAP);
  assert.deepEqual((await readdir(join(dir, "assets"))).sort(), ["index-4f2a.js", "style.css.map"]);
});

test("a refused key is an error", async () => {
  const dir = await build();
  const f = (async () => new Response(JSON.stringify({ error: "missing or invalid API key" }), { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(uploadSourceMaps({ dir, service: "s", release: "1", fetch: f }), /401 missing or invalid API key/);
});

test("the Vite plugin turns on hidden maps and serves paths under the base", () => {
  const p = flowhawkSourceMaps({ service: "storefront", release: "1.4.0" });
  assert.deepEqual(p.config({}), { build: { sourcemap: "hidden" } });
  assert.deepEqual(p.config({ build: { sourcemap: true } }), { build: { sourcemap: true } });
});
