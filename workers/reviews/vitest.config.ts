import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // The modules imported from ../get-urls/src import `jose` from their own folder, which has no
    // install here; this Worker's copy serves them, as the `[alias]` in wrangler.toml does.
    alias: { jose: fileURLToPath(new URL("./node_modules/jose", import.meta.url)) },
  },
  test: {
    include: ["test/**/*.test.ts"],
    // Each file starts its own local D1 (workerd); running them one at a time keeps that light.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
