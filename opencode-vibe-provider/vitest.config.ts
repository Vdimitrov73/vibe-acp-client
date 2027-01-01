import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests must exercise the facade built from the same checkout, so the
// specifier aliases to the live sources.
const rootFacade = fileURLToPath(
  new URL("../src/vibe/index.ts", import.meta.url),
);

export default defineConfig({
  resolve: {
    alias: [{ find: "vibe-acp-client/vibe", replacement: rootFacade }],
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/helpers/isolate-env.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    passWithNoTests: true,
    // Files spawn subprocesses (fake agent / opencode serve); keep them serial.
    fileParallelism: false,
  },
});
