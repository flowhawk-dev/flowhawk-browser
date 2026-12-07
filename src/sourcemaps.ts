// Source map upload for builds (Node only, never bundled into the page): finds the .map files next to the
// built scripts and sends them to /v1/sourcemaps with an upload key. The CLI (`flowhawk sourcemaps upload`)
// and the Vite plugin (./vite.ts) both use it.
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join, relative } from "node:path";
import type { SourceMapUploadResult } from "@flowhawk/schema";
import { DEFAULT_ENDPOINT } from "./core";

export type UploadOptions = {
  /** The build output folder, e.g. dist. */
  dir: string;
  /** The service name the SDK is started with. */
  service: string;
  /** The release, the same value the SDK reports as `version` (service.version). */
  release: string;
  /** Where `dir` is served from: "~/" (default, any host), "~/static/" or a full URL. */
  urlPrefix?: string;
  /** An upload key (Settings > API keys). Default FLOWHAWK_UPLOAD_KEY. Local dev mode accepts none. */
  apiKey?: string;
  /** Flowhawk API URL. Default FLOWHAWK_API_URL or http://localhost:4000. */
  endpoint?: string;
  /** Delete the .map files after a successful upload, so they are not deployed publicly. */
  deleteAfterUpload?: boolean;
  fetch?: typeof fetch;
};

export type FoundMap = { url: string; mapFile: string; bytes: number };

/** Requests stay under this size; bigger builds go in several requests. */
const BATCH_BYTES = 24 * 1024 * 1024;

const join2 = (prefix: string, path: string) => `${prefix.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;

/** Every `x.js.map` (or .mjs/.cjs) under `dir`, with the URL its script is served at. */
export async function findSourceMaps(dir: string, urlPrefix = "~/"): Promise<FoundMap[]> {
  const out: FoundMap[] = [];
  async function walk(d: string) {
    for (const name of await readdir(d)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const abs = join(d, name);
      const s = await stat(abs);
      if (s.isDirectory()) await walk(abs);
      else if (/\.(m|c)?js\.map$/.test(name)) out.push({ url: join2(urlPrefix, relative(dir, abs).replace(/\\/g, "/").replace(/\.map$/, "")), mapFile: abs, bytes: s.size });
    }
  }
  await walk(dir);
  return out.sort((a, b) => a.url.localeCompare(b.url));
}

/** Uploads every map in `dir`. Throws when the platform refuses the key or a request fails. */
export async function uploadSourceMaps(o: UploadOptions): Promise<SourceMapUploadResult & { found: number }> {
  if (!o.service || !o.release) throw new Error("service and release are required");
  const endpoint = (o.endpoint ?? process.env.FLOWHAWK_API_URL ?? DEFAULT_ENDPOINT).replace(/\/$/, "");
  const key = o.apiKey ?? process.env.FLOWHAWK_UPLOAD_KEY ?? "";
  const doFetch = o.fetch ?? fetch;
  const maps = await findSourceMaps(o.dir, o.urlPrefix);
  const result: SourceMapUploadResult & { found: number } = { uploaded: [], errors: [], found: maps.length };
  const batches: FoundMap[][] = [];
  let size = 0;
  for (const m of maps) {
    if (!batches.length || size + m.bytes > BATCH_BYTES) {
      batches.push([]);
      size = 0;
    }
    batches[batches.length - 1]!.push(m);
    size += m.bytes;
  }
  for (const batch of batches) {
    const files = await Promise.all(batch.map(async (m) => ({ url: m.url, map: await readFile(m.mapFile, "utf8") })));
    const res = await doFetch(`${endpoint}/v1/sourcemaps`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ service: o.service, release: o.release, files }),
    });
    const body = (await res.json().catch(() => ({}))) as Partial<SourceMapUploadResult> & { error?: string };
    if (!res.ok && !body.errors?.length) throw new Error(`upload failed: ${res.status} ${body.error ?? ""}`.trim());
    result.uploaded.push(...(body.uploaded ?? []));
    result.errors.push(...(body.errors ?? []));
  }
  if (o.deleteAfterUpload && !result.errors.length) await Promise.all(maps.map((m) => unlink(m.mapFile).catch(() => undefined)));
  return result;
}
