/**
 * Vitest setup for every suite: points the OpenCode config, data, state and
 * cache directories at a throwaway directory, so a test that sets up the
 * whole plugin never reads the developer's settings or writes their log.
 *
 * The suites that start a real OpenCode host are left alone: they build a
 * complete environment for that host themselves (live-harness.ts).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, expect } from "vitest";

const REAL_HOST_SUITES = new Set([
  "elicitation-e2e.test.ts",
  "form-visibility.test.ts",
  "loading.test.ts",
]);

if (!REAL_HOST_SUITES.has(basename(expect.getState().testPath ?? ""))) {
  const root = mkdtempSync(join(tmpdir(), "provider-test-env-"));
  process.env["OPENCODE_CONFIG_DIR"] = join(root, "config", "opencode");
  process.env["XDG_CONFIG_HOME"] = join(root, "config");
  process.env["XDG_DATA_HOME"] = join(root, "data");
  process.env["XDG_STATE_HOME"] = join(root, "state");
  process.env["XDG_CACHE_HOME"] = join(root, "cache");

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });
}
