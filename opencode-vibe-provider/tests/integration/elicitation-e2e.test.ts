/**
 * End-to-end elicitation through the real provider on a real serve:
 * the fake ACP agent sends elicitation/create mid-prompt (mirroring Vibe
 * ask_user_question); the provider bridge creates a native session form;
 * the test then either answers it through the form API (turn resumes with
 * the answer) or lets the unseen grace expire (form cancelled, turn
 * resumes in chat). The agent is the deterministic fake (binary=node), so
 * no real model call or billing is involved. Turn progress is observed
 * through a probe plugin's event log.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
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
  ptyText,
  trackSpawnError,
  withServeTail,
  type ServeHandle,
  type Workspace,
  workspaceEnv,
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
// The interactive tests drive the TUI through POSIX script(1); Windows
// tests skip them rather than implementing a ConPTY backend.
const hasPty = process.platform !== "win32";

function probeSource(): string {
  return [
    'import { appendFileSync } from "node:fs";',
    'import { Plugin } from "@opencode/plugin";',
    "const logPath = process.env.PROBE_LOG;",
    "function log(record) { try { appendFileSync(logPath, JSON.stringify(record) + '\\n'); } catch {} }",
    "export default Plugin.define({",
    '  id: "elicitation-probe",',
    "  async setup(ctx) {",
    "    (async () => {",
    "      try {",
    "        for await (const event of ctx.event.subscribe({ types: ['session.idle', 'session.status', 'session.execution.started', 'session.execution.failed', 'session.execution.succeeded', 'session.step.failed', 'session.text.delta', 'session.text.ended', 'form.created', 'form.replied', 'form.cancelled'] })) {",
    "          log({ ev: 'event', event });",
    "        }",
    "      } catch (error) { log({ ev: 'subscribe_error', error: String(error) }); }",
    "    })();",
    "    const tick = async () => {",
    "      try {",
    "        const listed = await ctx.provider.list();",
    "        let models;",
    "        try { models = await ctx.model.list('vibe-agent'); } catch {",
    "          try { models = await ctx.model.list(); } catch { models = undefined; }",
    "        }",
    "        log({ ev: 'providers', listed, models });",
    "      } catch {}",
    "      setTimeout(tick, 1000).unref();",
    "    };",
    "    setTimeout(tick, 250).unref();",
    "  },",
    "});",
    "",
  ].join("\n");
}

async function bootE2E(
  workspace: Workspace,
  graceMs: number,
  transport?: "loopback" | "plugin",
  promptScenario = "elicit",
  hostToolsQuestion = false,
): Promise<{ serve: ServeHandle; probeLog: string }> {
  writeFileSync(
    join(workspace.project, "opencode.json"),
    JSON.stringify({
      plugins: [
        {
          package: PROVIDER_DIR,
          options: {
            minVersion: null,
            elicitationUnseenGraceMs: graceMs,
            ...(transport === undefined ? {} : { elicitationTransport: transport }),
          },
        },
      ],
    }),
  );
  // Executable overrides and hostTools are file-only: write them to the
  // provider settings file in the workspace config dir. hostTools enables the
  // bridged native question tool.
  writeFileSync(
    join(workspace.config, "vibe-agent.json"),
    JSON.stringify({
      binary: process.execPath,
      args: [FAKE_AGENT, "--scenario", "model", "--scenario", promptScenario],
      ...(hostToolsQuestion ? { hostTools: ["question"] } : {}),
    }),
  );
  const probeDir = join(workspace.project, ".opencode", "plugins", "probe");
  mkdirSync(probeDir, { recursive: true });
  writeFileSync(join(probeDir, "index.js"), probeSource());
  const probeLog = join(workspace.root, "probe-log.jsonl");
  // Discovery runs once at activation and degrades permanently to a
  // placeholder on failure; a cold bun start under load can flake it, so
  // allow one serve restart before failing the test.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const serve = await startServe(workspace, 0, { PROBE_LOG: probeLog });
    serves.push(serve);
    const boot = await fetch(
      `${serve.url}/api/location?directory=${encodeURIComponent(workspace.project)}`,
      { headers: authHeaders() },
    );
    expect(boot.status).toBeGreaterThan(0);
    // --service serves load project plugins on session creation rather
    // than on the location read; create a throwaway session to boot them.
    await fetch(`${serve.url}/api/session`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ title: "boot" }),
    }).catch(() => undefined);
    try {
      await waitFor(
        () => {
          try {
            // Provider registered is not enough: discovery must also have
            // published the fake models before a session can route to them.
            return readFileSync(probeLog, "utf8").includes("fake-model-a");
          } catch {
            return false;
          }
        },
        120_000,
        "probe observing vibe-agent fake-model-a published",
      );
      return { serve, probeLog };
    } catch (error) {
      const failure = withServeTail(
        new Error(`bootE2E attempt ${attempt + 1}: ${error instanceof Error ? error.message : String(error)}`),
        serve,
      );
      await stopServe(serve);
      serves.splice(serves.indexOf(serve), 1);
      if (attempt === 1) throw failure;
    }
  }
  throw new Error("unreachable boot state");
}

function unwrap(body: unknown): Record<string, unknown> {
  if (body !== null && typeof body === "object") {
    const record = body as Record<string, unknown>;
    if (record["data"] !== null && typeof record["data"] === "object") {
      return record["data"] as Record<string, unknown>;
    }
    return record;
  }
  return {};
}

async function apiJson(url: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    ...init,
    headers: { ...authHeaders(), "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

async function createSession(url: string): Promise<string> {
  const { status, body } = await apiJson(`${url}/api/session`, {
    method: "POST",
    body: JSON.stringify({
      title: "elicitation-e2e",
      model: { id: "fake-model-a", providerID: "vibe-agent" },
    }),
  });
  expect(status).toBeLessThan(300);
  const id = unwrap(body)["id"];
  expect(typeof id).toBe("string");
  return id as string;
}

async function promptSession(url: string, sessionID: string): Promise<void> {
  const { status } = await apiJson(`${url}/api/session/${sessionID}/prompt`, {
    method: "POST",
    body: JSON.stringify({ text: "ask me which format" }),
  });
  expect(status).toBeLessThan(300);
}

interface FormInfo {
  readonly id: string;
  readonly sessionID?: string;
  readonly title?: string;
  readonly fields?: readonly { readonly title?: string }[];
}

async function listForms(url: string, sessionID: string): Promise<FormInfo[]> {
  const { status, body } = await apiJson(`${url}/api/session/${sessionID}/form`);
  if (status >= 300) return [];
  const data = unwrap(body) as unknown;
  const list = Array.isArray(data) ? data : ((body as { readonly data?: unknown })?.data ?? []);
  return Array.isArray(list) ? (list as FormInfo[]) : [];
}

async function waitForForm(url: string, sessionID: string): Promise<FormInfo> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const found = (await listForms(url, sessionID))[0];
    if (found !== undefined) return found;
    if (Date.now() > deadline) {
      throw new Error("elicitation form never appeared in the session form list");
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function formState(url: string, sessionID: string, formID: string): Promise<string> {
  const { body } = await apiJson(`${url}/api/session/${sessionID}/form/${formID}`);
  const state = unwrap(body)["state"] as { readonly status?: unknown } | undefined;
  return typeof state?.status === "string" ? state.status : "unknown";
}

async function waitForProbeText(probeLog: string, needle: string): Promise<void> {
  await waitFor(
    () => {
      try {
        return readFileSync(probeLog, "utf8").includes(needle);
      } catch {
        return false;
      }
    },
    120_000,
    `probe observing "${needle}"`,
  );
}

describe("Vibe elicitation end-to-end on a real serve (fake agent)", () => {
  (hasBinary ? it : it.skip)(
    "answering the form resolves the elicitation and the turn resumes with the answer",
    async () => {
      const workspace = createWorkspace("elicitation-e2e-answer-");
      workspaces.push(workspace);
      const { serve, probeLog } = await bootE2E(workspace, 120_000);
      const sessionID = await createSession(serve.url);
      await promptSession(serve.url, sessionID);

      const form = await waitForForm(serve.url, sessionID);
      expect(form.sessionID).toBe(sessionID);
      expect(JSON.stringify(form.fields)).toContain("Which format?");

      const reply = await apiJson(
        `${serve.url}/api/session/${sessionID}/form/${form.id}/reply`,
        { method: "POST", body: JSON.stringify({ answer: { q0: "json" } }) },
      );
      expect(reply.status).toBeLessThan(300);

      await waitForProbeText(probeLog, "got answer json");
      expect(await formState(serve.url, sessionID, form.id)).toBe("answered");
    },
    300_000,
  );

  (hasBinary ? it : it.skip)(
    "an unanswered form is cancelled at the grace bound and the turn continues in chat",
    async () => {
      const workspace = createWorkspace("elicitation-e2e-grace-");
      workspaces.push(workspace);
      // Plugin transport forces the untagged surface the grace protects;
      // the loopback surface (default) is live-visible and never graced.
      const { serve, probeLog } = await bootE2E(workspace, 8_000, "plugin");
      const sessionID = await createSession(serve.url);
      await promptSession(serve.url, sessionID);

      const form = await waitForForm(serve.url, sessionID);
      expect(form.sessionID).toBe(sessionID);

      // Never answer: after the 8 s grace the bridge cancels the form and
      // Vibe continues with the chat fallback text.
      await waitForProbeText(probeLog, "continuing in chat");
      expect(await formState(serve.url, sessionID, form.id)).toBe("cancelled");
    },
    300_000,
  );

  (hasBinary && hasPty ? it : it.skip)(
    "interactive embedded TUI: loopback form appears live mid-turn and Enter answers it",
    async () => {
      const workspace = createWorkspace("elicitation-e2e-tui-");
      workspaces.push(workspace);
      writeFileSync(
        join(workspace.config, "vibe-agent.json"),
        JSON.stringify({
          binary: process.execPath,
          args: [FAKE_AGENT, "--scenario", "model", "--scenario", "elicit"],
        }),
      );
      writeFileSync(
        join(workspace.project, "opencode.json"),
        JSON.stringify({
          model: "vibe-agent/fake-model-a",
          plugins: [
            {
              package: PROVIDER_DIR,
              options: {
                minVersion: null,
              },
            },
          ],
        }),
      );
      const probeDir = join(workspace.project, ".opencode", "plugins", "probe");
      mkdirSync(probeDir, { recursive: true });
      writeFileSync(join(probeDir, "index.js"), probeSource());
      const probeLog = join(workspace.root, "probe-log.jsonl");
      // The embedded backend is a managed service on a configured port;
      // the default (49374) belongs to the user's real service. Let OpenCode
      // allocate a free port once, then release it for the embedded service.
      const portProbe = await startServe(workspace, 0);
      const embeddedPort = portProbe.port;
      await stopServe(portProbe);
      spawnSync(OPENCODE_BIN, ["service", "set", "port", String(embeddedPort)], {
        cwd: workspace.project,
        env: workspaceEnv(workspace),
        timeout: 30_000,
      });

      // Embedded TUI: it spawns its own --service backend and registers
      // it, which is the topology loopback discovery needs (PID-verified).
      const ptyPath = join(workspace.root, "tui-embedded.typescript");
      const child: ChildProcess = spawn("script", ["-qec", OPENCODE_BIN, ptyPath], {
        cwd: workspace.project,
        env: workspaceEnv(workspace, {
          PROBE_LOG: probeLog,
          TERM: "xterm-256color",
          COLUMNS: "120",
          LINES: "40",
          OTUI_DUMP_CAPTURES: "true",
        }),
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdout?.on("data", () => undefined);
      child.stderr?.on("data", () => undefined);
      const childError = trackSpawnError(child);
      const pause = async (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      try {
        await waitFor(
          () => {
            const failed = childError();
            if (failed !== undefined) throw failed;
            return ptyText(ptyPath).includes("commands");
          },
          60_000,
          "embedded TUI rendering its prompt",
        );
        await waitForProbeText(probeLog, "fake-model-a");
        child.stdin?.write("ask me which format");
        await pause(800);
        child.stdin?.write("\r");
        await waitFor(
          () => {
            const text = ptyText(ptyPath);
            return text.includes("Which format?") && text.includes("1. JSON");
          },
          90_000,
          "live form dock rendering in the embedded TUI",
        );
        child.stdin?.write("\r");
        await waitForProbeText(probeLog, "got answer json");
      } finally {
        child.kill("SIGTERM");
        await pause(2_000);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        spawnSync(OPENCODE_BIN, ["service", "stop"], {
          cwd: workspace.project,
          env: workspaceEnv(workspace),
          timeout: 30_000,
        });
      }
    },
    300_000,
  );

  (hasBinary && hasPty ? it : it.skip)(
    "bridged native question fallback: dock renders live on a plain serve and Enter resumes the turn",
    async () => {
      const workspace = createWorkspace("elicitation-e2e-bridge-");
      workspaces.push(workspace);
      // Loopback-only on a plain (unregistered) serve: no elicitation
      // surface connects, so Vibe must use the bridged host question tool
      // (enabled file-only) instead of ACP elicitation.
      const { serve, probeLog } = await bootE2E(
        workspace,
        120_000,
        "loopback",
        "bridge-question",
        true,
      );
      const sessionID = await createSession(serve.url);

      const ptyPath = join(workspace.root, "tui-bridge.typescript");
      const spawnTui = (): {
        readonly child: ChildProcess;
        readonly error: () => Error | undefined;
      } => {
        const spawned: ChildProcess = spawn(
          "script",
          ["-qec", `${OPENCODE_BIN} --server ${serve.url} --session ${sessionID}`, ptyPath],
          {
            cwd: workspace.project,
            env: workspaceEnv(workspace, {
              TERM: "xterm-256color",
              COLUMNS: "120",
              LINES: "40",
              OTUI_DUMP_CAPTURES: "true",
            }),
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        spawned.stdout?.on("data", () => undefined);
        spawned.stderr?.on("data", () => undefined);
        return { child: spawned, error: trackSpawnError(spawned) };
      };
      const stopTui = async (tui: ChildProcess): Promise<void> => {
        tui.kill("SIGTERM");
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        if (tui.exitCode === null && tui.signalCode === null) tui.kill("SIGKILL");
      };
      let tui = spawnTui();
      let child = tui.child;
      try {
        try {
          await waitFor(
            () => {
              const failed = tui.error();
              if (failed !== undefined) throw failed;
              return ptyText(ptyPath).includes("elicitation-e2e");
            },
            60_000,
            "TUI rendering the session before the prompt",
          );
        } catch (firstError) {
          // One TUI restart against the warm serve, mirroring bootE2E's
          // serve restart above: a cold bun TUI attach that stalls under
          // accumulated full-suite load does not recover on its own, but
          // a fresh attach to the already-warm serve renders promptly.
          // The prompt is still sent only after a render is observed, so
          // no assertion is weakened - the wait is simply retried with a
          // fresh client instead of failing on a wedged first attach.
          await stopTui(tui.child);
          tui = spawnTui();
          child = tui.child;
          try {
            await waitFor(
              () => {
                const failed = tui.error();
                if (failed !== undefined) throw failed;
                return ptyText(ptyPath).includes("elicitation-e2e");
              },
              60_000,
              "TUI rendering the session before the prompt after one restart",
            );
          } catch {
            throw firstError;
          }
        }
        await promptSession(serve.url, sessionID);
        await waitFor(
          () => {
            const failed = tui.error();
            if (failed !== undefined) throw failed;
            const text = ptyText(ptyPath);
            return text.includes("Which format?") && text.includes("1. JSON");
          },
          90_000,
          "native question dock rendering live in the attached TUI",
        );
        child.stdin?.write("\r");
        await waitForProbeText(probeLog, "bridge-question:");
        const raw = readFileSync(probeLog, "utf8");
        expect(/json/i.test(raw)).toBe(true);
      } finally {
        await stopTui(child);
      }
    },
    300_000,
  );
});

