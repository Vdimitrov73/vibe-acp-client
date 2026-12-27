/**
 * Real-server loading proof: booting the installed OpenCode binary with this
 * package in a throwaway project config (vibe-agent.json: binary = node, agent
 * = fake-agent with the `model` scenario) must publish `vibe-agent` with both
 * fake models. A probe plugin samples ctx.provider.list() into a JSONL log;
 * the location boot request triggers lazy plugin loading, like the former
 * package loading suites. No model prompt is ever sent.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  authHeaders,
  createWorkspace,
  OPENCODE_BIN,
  removeWorkspace,
  startServe,
  stopServe,
  waitFor,
  type ServeHandle,
  type Workspace,
} from "../helpers/live-harness.js";

const PROVIDER_DIR = fileURLToPath(new URL("../../", import.meta.url));
const FAKE_AGENT = fileURLToPath(
  new URL("../../../tests/fake-agent/fake-agent.mjs", import.meta.url),
);

const workspaces: Workspace[] = [];
const serves: ServeHandle[] = [];

afterEach(async () => {
  for (const serve of serves.splice(0)) await stopServe(serve);
  for (const workspace of workspaces.splice(0)) removeWorkspace(workspace);
});

const hasBinary = existsSync(OPENCODE_BIN);

describe("vibe provider loading on a real opencode serve", () => {
  (hasBinary ? it : it.skip)(
    "publishes provider vibe-agent with the discovered fake models",
    async () => {
      const workspace = createWorkspace("vibe-provider-loading-");
      workspaces.push(workspace);
      const probeLog = join(workspace.root, "probe-log.jsonl");

      // Executable overrides are file-only: the workspace's global config dir.
      writeFileSync(
        join(workspace.config, "vibe-agent.json"),
        JSON.stringify({
          binary: process.execPath,
          args: [FAKE_AGENT, "--scenario", "stream", "--scenario", "model"],
        }),
      );
      writeFileSync(
        join(workspace.project, "opencode.json"),
        JSON.stringify({
          plugins: [
            {
              package: PROVIDER_DIR,
              options: {
                // The fake agent reports 0.0.0-test; production keeps the floor.
                minVersion: null,
              },
            },
          ],
        }),
      );

      const probeDir = join(workspace.project, ".opencode", "plugins", "probe");
      mkdirSync(probeDir, { recursive: true });
      writeFileSync(
        join(probeDir, "index.js"),
        [
          'import { appendFileSync } from "node:fs";',
          'import { Plugin } from "@opencode/plugin";',
          "const log = process.env.PROBE_LOG;",
          "export default Plugin.define({",
          '  id: "vibe-provider-probe",',
          "  async setup(ctx) {",
          "    const tick = async () => {",
          "      try {",
          "        const listed = await ctx.provider.list();",
          "        let models;",
          "        try { models = await ctx.model.list('vibe-agent'); } catch {",
          "          try { models = await ctx.model.list(); } catch { models = undefined; }",
          "        }",
          '        appendFileSync(log, JSON.stringify({ ev: "providers", listed, models }) + "\\n");',
          "      } catch {",
          "        // The server may be shutting down; the reader takes the last line.",
          "      }",
          "      setTimeout(tick, 1000).unref();",
          "    };",
          "    setTimeout(tick, 250).unref();",
          "  },",
          "});",
          "",
        ].join("\n"),
      );

      const serve = await startServe(workspace, 0, {
        PROBE_LOG: probeLog,
      });
      serves.push(serve);

      // Lazy location boot: plugins load on the first location-scoped request.
      const boot = await fetch(
        `${serve.url}/api/location?directory=${encodeURIComponent(workspace.project)}`,
        { headers: authHeaders() },
      );
      expect(boot.status).toBeGreaterThan(0);

      await waitFor(
        () => {
          try {
            const raw = readFileSync(probeLog, "utf8");
            return raw.includes("vibe-agent") && raw.includes("fake-model-a");
          } catch {
            return false;
          }
        },
        120_000,
        "probe observing provider vibe-agent with fake-model-a (serve output follows)",
      );
    },
    240_000,
  );
});
