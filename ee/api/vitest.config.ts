import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// ee imports the core API as @factrove/api/dist/*.js, as it does in the image. Tests point those
// imports at the core sources, so ee and core load the same modules. scripts/ee-api-test.mjs links
// the shared packages into ee/api/node_modules before it runs this config.
const apiSrc = fileURLToPath(new URL("../../apps/api/src/", import.meta.url));

export default defineConfig({
  resolve: {
    alias: [{ find: /^@factrove\/api\/dist\/(.*)\.js$/, replacement: `${apiSrc}$1.ts` }],
  },
  esbuild: {
    tsconfigRaw: {
      compilerOptions: {
        experimentalDecorators: true,
      },
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
