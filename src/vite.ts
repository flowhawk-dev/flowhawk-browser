// Vite plugin: builds hidden source maps, uploads them to Flowhawk after the build, and removes them from
// the output so they are never served. Use the same release as the SDK's `version`:
//
//   import { flowhawkSourceMaps } from "@flowhawk/browser/vite";
//   plugins: [flowhawkSourceMaps({ service: "storefront", release: process.env.RELEASE! })]
import { resolve } from "node:path";
import { uploadSourceMaps, type UploadOptions } from "./sourcemaps";

export type VitePluginOptions = Omit<UploadOptions, "dir" | "fetch"> & {
  /** Skip the upload (e.g. local builds). Default: skip when release is empty. */
  disabled?: boolean;
};

/** The part of Vite's plugin API this uses; Vite is not a dependency. */
type VitePlugin = {
  name: string;
  apply: "build";
  enforce: "post";
  config(cfg: { build?: { sourcemap?: unknown } }): { build: { sourcemap: unknown } };
  configResolved(cfg: { root: string; base: string; build: { outDir: string } }): void;
  closeBundle(): Promise<void>;
};

export function flowhawkSourceMaps(opts: VitePluginOptions): VitePlugin {
  let outDir = "";
  let base = "/";
  return {
    name: "flowhawk-sourcemaps",
    apply: "build",
    enforce: "post",
    // "hidden": maps are written but the scripts don't point to them, so browsers never ask for them.
    config: (cfg) => ({ build: { sourcemap: cfg.build?.sourcemap ?? "hidden" } }),
    configResolved(cfg) {
      outDir = resolve(cfg.root, cfg.build.outDir);
      base = cfg.base;
    },
    async closeBundle() {
      if (opts.disabled ?? !opts.release) return;
      const prefix = opts.urlPrefix ?? (/^https?:\/\//.test(base) ? base : `~${base.startsWith("/") ? base : `/${base}`}`);
      const r = await uploadSourceMaps({ deleteAfterUpload: true, ...opts, urlPrefix: prefix, dir: outDir });
      for (const e of r.errors) console.warn(`[flowhawk] ${e.url}: ${e.error}`);
      console.log(`[flowhawk] uploaded ${r.uploaded.length} of ${r.found} source maps for ${opts.service}@${opts.release}`);
    },
  };
}
