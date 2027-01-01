/**
 * The provider may read model metadata and AGENTS.md from the Vibe home only
 * because nothing secret in those files can leak (owner decision OD-1). This
 * plants a fake secret in every realistic spot, runs discovery, one good turn
 * and one failing turn against the fake agent, and searches everything the
 * provider wrote, published, streamed or sent.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LanguageModelV3, LanguageModelV3Prompt } from "@ai-sdk/provider";
import { createProviderPlugin } from "../../src/index.js";
import { PACKAGE_NAME } from "../../src/publish.js";

const FAKE_AGENT = fileURLToPath(
  new URL("../../../tests/fake-agent/fake-agent.mjs", import.meta.url),
);
const SECRET = "planted-secret";
const MODEL = "fake-model-a";
const CONTEXT = 54_321;

const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function plantVibeHome(vibeHome: string): string {
  const agents = `Be brief. ${SECRET}-agents\n`;
  const toml = (spot: string): string =>
    [
      `api_key = "${SECRET}-${spot}-top"`,
      "[[providers]]",
      `name = "${SECRET}-${spot}-provider"`,
      "[[models]]",
      `name = "${MODEL}"`,
      `max_context_length = ${CONTEXT}`,
      `api_key = "${SECRET}-${spot}-model"`,
      `broken ${SECRET}-${spot}-malformed "`,
      "[[mcp_servers]]",
      `headers = { Authorization = "Bearer ${SECRET}-${spot}-mcp" }`,
      "",
    ].join("\n");
  mkdirSync(vibeHome, { recursive: true });
  writeFileSync(join(vibeHome, "AGENTS.md"), agents);
  writeFileSync(join(vibeHome, "config.toml"), toml("config"));
  writeFileSync(
    join(vibeHome, "managed_config_cache.json"),
    JSON.stringify({
      a: { stored_at_timestamp: 1, payload: toml("managed"), token: `${SECRET}-managed-json` },
    }),
  );
  writeFileSync(
    join(vibeHome, "model_catalog_cache.json"),
    JSON.stringify({
      a: {
        token: `${SECRET}-catalog-section`,
        payload: {
          key: `${SECRET}-catalog-payload`,
          models: [{ id: MODEL, aliases: [], api_key: `${SECRET}-catalog-model` }],
        },
      },
    }),
  );
  return agents;
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

describe("secrets in the Vibe home (OD-1)", () => {
  it.each([
    { scenario: "stream", fails: false },
    { scenario: "error", fails: true },
  ])("never leave it: discovery and a turn ($scenario)", async ({ scenario, fails }) => {
    const root = mkdtempSync(join(tmpdir(), "vibe-home-secrets-"));
    dirs.push(root);
    const vibeHome = join(root, "vibe-home");
    const agents = plantVibeHome(vibeHome);
    const out = join(root, "out");
    const project = join(root, "project");
    const config = join(out, "config");
    for (const dir of [project, config]) mkdirSync(dir, { recursive: true });
    vi.stubEnv("VIBE_HOME", vibeHome);
    vi.stubEnv("OPENCODE_CONFIG_DIR", config);
    vi.stubEnv("XDG_DATA_HOME", join(out, "data"));
    vi.stubEnv("VIBE_ACP_DEBUG", join(out, "trace.jsonl"));
    vi.stubEnv("VIBE_ACP_PERF_TRACE", join(out, "perf.jsonl"));
    // Everything the agent receives, byte for byte (its own log omits prompts).
    const agentInput = join(out, "agent-input.jsonl");
    const tap = join(root, "tap.mjs");
    writeFileSync(
      tap,
      `import { appendFileSync } from "node:fs";
      const push = process.stdin.push;
      process.stdin.push = function (chunk, ...rest) {
        if (chunk) appendFileSync(${JSON.stringify(agentInput)}, chunk);
        return push.call(this, chunk, ...rest);
      };`,
    );
    writeFileSync(
      join(config, "vibe-agent.json"),
      JSON.stringify({
        binary: process.execPath,
        args: [
          "--import",
          pathToFileURL(tap).href,
          FAKE_AGENT,
          ...[scenario, "model", "thinking"].flatMap((name) => ["--scenario", name]),
        ],
        minVersion: null,
        prestart: false,
        elicitationTransport: "plugin",
      }),
    );

    const published: unknown[] = [];
    const hooks = new Map<string, (event: never) => unknown>();
    const hook = async (name: string, callback: (event: never) => unknown) => {
      hooks.set(name, callback);
      return { dispose: async () => undefined };
    };
    const teardown = (await createProviderPlugin({ projectDir: project }).setup({
      options: {},
      provider: {
        reload: async () => undefined,
        transform: async (callback: (editor: unknown) => void) => {
          callback({
            add: (input: unknown) => published.push(input),
            list: () => [],
            get: () => undefined,
            update: () => undefined,
            remove: () => undefined,
            models: { set: () => undefined, update: () => undefined, remove: () => undefined },
          });
          return { dispose: async () => undefined };
        },
      },
      aisdk: { hook },
      session: { hook, get: async () => ({ location: { directory: project } }) },
      permission: { assert: async () => undefined },
      event: { subscribe: async function* () {} },
    } as never)) as () => Promise<void>;

    const seen: unknown[] = [];
    try {
      const sdkEvent: { package: string; sdk?: { languageModel(id: string): LanguageModelV3 } } = {
        package: PACKAGE_NAME,
      };
      await hooks.get("sdk")?.(sdkEvent as never);
      const headers: Record<string, string> = { "x-opencode-session-id": "ses-1" };
      await hooks.get("model.request")?.({ sessionID: "ses-1", agent: "build", headers } as never);
      const prompt: LanguageModelV3Prompt = [
        { role: "system", content: `Instructions from: ${join(vibeHome, "AGENTS.md")}\n${agents}` },
        { role: "user", content: [{ type: "text", text: "control-prompt" }] },
      ];
      try {
        const { stream } = await sdkEvent.sdk!.languageModel(MODEL).doStream({ prompt, headers });
        for await (const part of stream) seen.push(part);
      } catch (error) {
        seen.push({ type: "error", error });
      }
    } finally {
      await teardown();
    }

    const shown = seen.map((part) => {
      const error = (part as { error?: unknown }).error;
      return error instanceof Error
        ? `error ${error.message} ${error.stack} ${String(error.cause)}`
        : JSON.stringify(part);
    });
    const places = new Map<string, string>([
      ["published catalogue", JSON.stringify(published)],
      ["stream parts and errors", shown.join("\n")],
      ...filesUnder(out).map((file) => [file, readFileSync(file, "utf8")] as const),
    ]);

    // Controls: the metadata was read, the turn ran as intended, and the
    // search covers what the agent received.
    expect(places.get("published catalogue")).toContain(String(CONTEXT));
    expect(places.get(join(config, "vibe-agent-catalog.json"))).toContain(String(CONTEXT));
    expect(places.get(agentInput)).toContain("control-prompt");
    expect(shown.some((text) => text.startsWith("error ") || text.includes('"error"'))).toBe(fails);

    const leaks = [...places].filter(([, text]) => text.includes(SECRET)).map(([place]) => place);
    expect(leaks).toEqual([]);
  });
});
