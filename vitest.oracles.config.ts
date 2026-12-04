import * as NodeURL from "node:url";
import { defineConfig } from "vite-plus/test/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.oracle.test.ts", "{apps,packages}/*/src/**/*.oracle.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/.repos/**", "**/.onicode/**"],
    hookTimeout: 60_000,
    testTimeout: 60_000,
    retry: 0,
    setupFiles: [
      NodeURL.fileURLToPath(
        new URL("./packages/shared/src/testing/longTempDir.ts", import.meta.url),
      ),
      NodeURL.fileURLToPath(
        new URL("./packages/shared/src/testing/providerEnv.ts", import.meta.url),
      ),
      NodeURL.fileURLToPath(new URL("./packages/shared/src/testing/gitEnv.ts", import.meta.url)),
    ],
  },
});
