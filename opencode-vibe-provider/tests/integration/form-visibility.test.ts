/**
 * Real-server form visibility: a probe plugin creates a native
 * `session.form` form on the installed OpenCode serve; the suite then
 * verifies the form through the plugin API, the HTTP API (list/get/reply),
 * plugin event subscription (form.created/replied), and the real TUI
 * typescript. No model prompt is ever sent.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  authHeaders,
  binaryVersion,
  createWorkspace,
  OPENCODE_BIN,
  ptyText,
  removeWorkspace,
  runPtyTui,
  startServe,
  stopServe,
  trackSpawnError,
  waitFor,
  withServeTail,
  type ServeHandle,
  type Workspace,
  workspaceEnv,
} from "../helpers/live-harness.js";

// The promise client's event stream uses Promise.withResolvers (Node 22+;
// the production Bun runtime has it natively). Polyfill for Node 20 tests.
if (typeof (Promise as unknown as { withResolvers?: unknown }).withResolvers !== "function") {
  (Promise as unknown as Record<string, unknown>)["withResolvers"] = function <T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

const workspaces: Workspace[] = [];
const serves: ServeHandle[] = [];

afterEach(async () => {
  for (const serve of serves.splice(0)) await stopServe(serve);
  for (const workspace of workspaces.splice(0)) removeWorkspace(workspace);
});

const hasBinary = existsSync(OPENCODE_BIN);
// The TUI tests drive OpenCode through POSIX script(1)/timeout; Windows
// skips them rather than implementing a ConPTY backend.
const hasPty = process.platform !== "win32";

function probeSource(): string {
  return [
    'import { appendFileSync, existsSync } from "node:fs";',
    'import { Plugin } from "@opencode/plugin";',
    "const logPath = process.env.PROBE_LOG;",
    "const createdDelayMs = Number(process.env.PROBE_FORM_DELAY_MS ?? '0');",
    "const triggerPath = process.env.PROBE_FORM_TRIGGER;",
    "function log(record) { try { appendFileSync(logPath, JSON.stringify(record) + '\\n'); } catch {} }",
    "export default Plugin.define({",
    '  id: "form-probe",',
    "  async setup(ctx) {",
    "    (async () => {",
    "      try {",
    "        for await (const event of ctx.event.subscribe({ types: ['form.created', 'form.replied', 'form.cancelled'] })) {",
    "          log({ ev: 'form_event', event });",
    "        }",
    "      } catch (error) { log({ ev: 'form_subscribe_error', error: String(error) }); }",
    "    })();",
    "    try {",
    "      const session = await ctx.session.create({ title: 'form-probe-session' });",
    "      log({ ev: 'session_created', id: session.id });",
    "      if (createdDelayMs > 0) await new Promise((r) => setTimeout(r, createdDelayMs));",
    "      while (triggerPath && !existsSync(triggerPath)) await new Promise((r) => setTimeout(r, 100));",
    "      const info = await ctx.session.form.create({",
    "        sessionID: session.id,",
    "        title: 'Probe question?',",
    "        metadata: { kind: 'question' },",
    "        fields: [{ key: 'q0', type: 'string', title: 'Which format?', required: true, custom: true, options: [{ value: 'json', label: 'JSON' }, { value: 'yaml', label: 'YAML' }] }],",
    "      });",
    "      log({ ev: 'form_created', id: info.id, sessionID: session.id, info });",
    "      const listed = await ctx.session.form.list({ sessionID: session.id });",
    "      log({ ev: 'form_list_plugin', ids: (listed ?? []).map((f) => f.id) });",
    "      for (;;) {",
    "        const detail = await ctx.session.form.get({ sessionID: session.id, formID: info.id });",
    "        log({ ev: 'form_state', state: detail?.state });",
    "        if (detail?.state?.status !== 'pending') break;",
    "        await new Promise((r) => setTimeout(r, 500));",
    "      }",
    "    } catch (error) { log({ ev: 'probe_error', error: String(error) }); }",
    "  },",
    "});",
    "",
  ].join("\n");
}

interface ProbeRecord {
  readonly ev?: string;
  readonly id?: string;
  readonly sessionID?: string;
  readonly state?: { readonly status?: string; readonly answer?: unknown };
  readonly [key: string]: unknown;
}

function readProbe(path: string): ProbeRecord[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as ProbeRecord);
  } catch {
    return [];
  }
}

async function bootServe(
  workspace: Workspace,
  delayMs: number,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<{ serve: ServeHandle; probeLog: string }> {
  const probeDir = join(workspace.project, ".opencode", "plugins", "probe");
  mkdirSync(probeDir, { recursive: true });
  writeFileSync(join(probeDir, "index.js"), probeSource());
  const probeLog = join(workspace.root, "probe-log.jsonl");
  // Probe plugin setup (session create) is load-sensitive in full-suite
  // sequencing; restart the serve once if it does not come up.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const serve = await startServe(workspace, 0, {
      PROBE_LOG: probeLog,
      PROBE_FORM_DELAY_MS: String(delayMs),
      ...extraEnv,
    });
    serves.push(serve);
    const boot = await fetch(
      `${serve.url}/api/location?directory=${encodeURIComponent(workspace.project)}`,
      { headers: authHeaders() },
    );
    expect(boot.status).toBeGreaterThan(0);
    try {
      await waitForRecord(
        probeLog,
        (record) => record.ev === "session_created",
        "probe creating its session",
      );
      return { serve, probeLog };
    } catch (error) {
      const failure = withServeTail(
        new Error(`bootServe attempt ${attempt + 1}: ${error instanceof Error ? error.message : String(error)}`),
        serve,
      );
      await stopServe(serve);
      serves.splice(serves.indexOf(serve), 1);
      if (attempt === 1) throw failure;
    }
  }
  throw new Error("unreachable boot state");
}

async function waitForRecord(
  probeLog: string,
  predicate: (record: ProbeRecord) => boolean,
  label: string,
): Promise<ProbeRecord> {
  let found: ProbeRecord | undefined;
  await waitFor(
    () => {
      found = readProbe(probeLog).find(predicate);
      return found !== undefined;
    },
    120_000,
    label,
  );
  return found!;
}

/**
 * Whether the TUI has opened the session with this title. Reads the terminal
 * window title, which is written whole: OpenCode animates the title in its
 * tab bar a few cells at a time, so a screen-text match on it is flaky.
 */
function openedSession(ptyPath: string, title: string): boolean {
  return existsSync(ptyPath) && readFileSync(ptyPath, "utf8").includes(`\u001b]0;OC | ${title}\u0007`);
}

async function discoverFormPaths(url: string): Promise<string[]> {
  for (const candidate of ["/api/openapi.json", "/openapi.json", "/api/docs/openapi.json"]) {
    try {
      const response = await fetch(`${url}${candidate}`, { headers: authHeaders() });
      if (!response.ok) continue;
      const spec = (await response.json()) as { paths?: Record<string, unknown> };
      const paths = Object.keys(spec.paths ?? {}).filter((path) => path.includes("form"));
      if (paths.length > 0) return paths;
    } catch {
      // Try the next candidate shape.
    }
  }
  return [];
}

describe("native session.form on a real opencode serve", () => {
  (hasBinary ? it : it.skip)(
    "plugin API + HTTP list/reply + plugin event subscription all observe the form",
    async () => {
      const workspace = createWorkspace("form-visibility-api-");
      workspaces.push(workspace);
      const { serve, probeLog } = await bootServe(workspace, 0);

      const created = await waitForRecord(
        probeLog,
        (record) => record.ev === "form_created",
        "probe creating a form",
      );
      const formID = created.id!;
      const sessionID = created.sessionID!;
      expect(formID).toBeTruthy();

      const listed = await waitForRecord(
        probeLog,
        (record) => record.ev === "form_list_plugin",
        "plugin form.list",
      );
      expect(JSON.stringify(listed)).toContain(formID);

      const paths = await discoverFormPaths(serve.url);
      expect(paths.join("\n"), `form paths in OpenAPI spec (got: ${paths.join(", ")})`).not.toBe("");

      const listPath = paths.find((path) => path.includes("form") && !path.includes("{formID}"));
      expect(listPath).toBeTruthy();
      const listResponse = await fetch(
        `${serve.url}${listPath!.replace("{sessionID}", sessionID)}`,
        { headers: authHeaders() },
      );
      expect(listResponse.status).toBe(200);
      expect(JSON.stringify(await listResponse.json())).toContain(formID);

      const replyPath = paths.find((path) => path.includes("reply"));
      expect(replyPath).toBeTruthy();
      const replyResponse = await fetch(
        `${serve.url}${replyPath!.replace("{sessionID}", sessionID).replace("{formID}", formID)}`,
        {
          method: "POST",
          headers: { ...authHeaders(), "content-type": "application/json" },
          body: JSON.stringify({ answer: { q0: "json" } }),
        },
      );
      expect(replyResponse.status).toBeLessThan(300);

      const answered = await waitForRecord(
        probeLog,
        (record) => record.ev === "form_state" && record.state?.status === "answered",
        "probe observing answered state",
      );
      expect(JSON.stringify(answered.state?.answer)).toContain("json");

      await waitForRecord(
        probeLog,
        (record) =>
          record.ev === "form_event" &&
          JSON.stringify(record.event).includes("form.replied"),
        "plugin subscription observing form.replied",
      );
    },
    240_000,
  );

  (hasBinary && hasPty ? it : it.skip)(
    "a plugin-created form renders live in the attached TUI from OpenCode 2.7.0 on, and not before (F13)",
    async () => {
      const workspace = createWorkspace("form-visibility-tui-");
      workspaces.push(workspace);
      // F13: before OpenCode 2.7.0, forms created via the plugin API publish
      // form.created WITHOUT the location envelope tag that HTTP-created
      // forms carry, so location-scoped GUI/TUI subscribers never receive
      // them live (they render on open via list hydration - next test).
      // 2.7.0 tags the event and the TUI renders the form (2.6.6 and 2.6.7
      // checked without, 2.7.0 with). Any v2 host is supported, so both
      // sides stay pinned; the older one is why forms.ts has a grace cancel.
      const [major = 0, minor = 0] = binaryVersion().split(".").map(Number);
      const rendersLive = major > 2 || (major === 2 && minor >= 7);
      const trigger = join(workspace.root, "create-form");
      const { serve, probeLog } = await bootServe(workspace, 0, { PROBE_FORM_TRIGGER: trigger });

      const session = await waitForRecord(
        probeLog,
        (record) => record.ev === "session_created",
        "probe creating its session",
      );
      const ptyPath = join(workspace.root, "tui.typescript");
      const run = runPtyTui(workspace, serve.url, session.id!, {
        ptyPath,
        timeoutSeconds: 45,
      });
      // Create the form only once the TUI has opened the session and had time
      // to finish its initial form list, so hydration cannot explain a render.
      await waitFor(
        () => openedSession(ptyPath, "form-probe-session"),
        30_000,
        "TUI opening the session before the form exists",
      );
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(ptyText(ptyPath)).not.toContain("Which format?");
      writeFileSync(trigger, "");
      // Unscoped plugin subscription receives the broadcast on every version.
      const broadcast = await waitForRecord(
        probeLog,
        (record) =>
          record.ev === "form_event" &&
          JSON.stringify(record.event).includes("form.created"),
        "plugin subscription observing form.created",
      );
      const event = broadcast.event as { readonly location?: { readonly directory?: string } };
      expect(event.location?.directory).toBe(rendersLive ? workspace.project : undefined);
      const result = await run;
      expect(result.code).toBeDefined();
      const text = ptyText(ptyPath);
      if (rendersLive) expect(text, text.slice(-4_000)).toContain("Which format?");
      else expect(text).not.toContain("Which format?");
    },
    240_000,
  );

  (hasBinary && hasPty ? it : it.skip)(
    "the real TUI renders a form that already existed when it attaches",
    async () => {
      const workspace = createWorkspace("form-visibility-tui-pre-");
      workspaces.push(workspace);
      const { serve, probeLog } = await bootServe(workspace, 0);

      const session = await waitForRecord(
        probeLog,
        (record) => record.ev === "form_created",
        "probe creating the form before the TUI attaches",
      );
      const ptyPath = join(workspace.root, "tui.typescript");
      const result = await runPtyTui(workspace, serve.url, session.sessionID!, {
        ptyPath,
        timeoutSeconds: 35,
      });
      expect(result.code).toBeDefined();
      const text = ptyText(ptyPath);
      expect(text, text.slice(-4_000)).toContain("Which format?");
    },
    240_000,
  );

  (hasBinary && hasPty ? it : it.skip)(
    "the real TUI renders a form created via HTTP while it is attached",
    async () => {
      const workspace = createWorkspace("form-visibility-tui-http-");
      workspaces.push(workspace);
      // Probe form delay is effectively never; the test creates the form
      // itself over HTTP while the TUI is attached.
      const { serve, probeLog } = await bootServe(workspace, 600_000);

      const session = await waitForRecord(
        probeLog,
        (record) => record.ev === "session_created",
        "probe creating its session",
      );
      const sessionID = session.id!;
      const ptyPath = join(workspace.root, "tui.typescript");
      const run = runPtyTui(workspace, serve.url, sessionID, {
        ptyPath,
        timeoutSeconds: 45,
      });
      const paths = await discoverFormPaths(serve.url);
      const createPath = paths.find(
        (path) => path.includes("form") && !path.includes("{formID}"),
      );
      expect(createPath, `form paths: ${paths.join(", ")}`).toBeTruthy();
      const created = await fetch(
        `${serve.url}${createPath!.replace("{sessionID}", sessionID)}`,
        {
          method: "POST",
          headers: { ...authHeaders(), "content-type": "application/json" },
          body: JSON.stringify({
            sessionID,
            title: "Probe question?",
            metadata: { kind: "question" },
            fields: [
              {
                key: "q0",
                type: "string",
                title: "Which format?",
                required: true,
                custom: true,
                options: [
                  { value: "json", label: "JSON" },
                  { value: "yaml", label: "YAML" },
                ],
              },
            ],
          }),
        },
      );
      expect(created.status).toBeLessThan(300);
      await waitForRecord(
        probeLog,
        (record) =>
          record.ev === "form_event" && JSON.stringify(record.event).includes("form.created"),
        "plugin subscription observing HTTP-created form.created",
      );
      const result = await run;
      expect(result.code).toBeDefined();
      const text = ptyText(ptyPath);
      expect(text, text.slice(-4_000)).toContain("Which format?");
    },
    240_000,
  );

  (hasBinary ? it : it.skip)(
    "installed serve exposes no model-free native question trigger (OpenAPI surface)",
    async () => {
      const workspace = createWorkspace("form-visibility-openapi-");
      workspaces.push(workspace);
      const { serve } = await bootServe(workspace, 600_000);
      let allPaths: string[] = [];
      for (const candidate of ["/api/openapi.json", "/openapi.json", "/api/docs/openapi.json"]) {
        const response = await fetch(`${serve.url}${candidate}`, {
          headers: authHeaders(),
        });
        if (!response.ok) continue;
        const spec = (await response.json()) as { paths?: Record<string, unknown> };
        allPaths = Object.keys(spec.paths ?? {});
        if (allPaths.length > 0) break;
      }
      expect(allPaths.length).toBeGreaterThan(0);
      // The native question tool is model-invoked only: no HTTP route
      // creates a question/form independently of the session form API.
      expect(allPaths.filter((path) => path.includes("form")).join("\n")).toContain("/form");
      const questionPaths = allPaths.filter((path) => /question/i.test(path));
      expect(questionPaths.join("\n")).toBe("");
    },
    240_000,
  );

  (hasBinary && hasPty ? it : it.skip)(
    "interactive TUI: answering a hydrated pending form by keystrokes resolves it",
    async () => {
      const workspace = createWorkspace("form-visibility-tui-keys-");
      workspaces.push(workspace);
      const { serve, probeLog } = await bootServe(workspace, 0);
      const created = await waitForRecord(
        probeLog,
        (record) => record.ev === "form_created",
        "probe creating the form before the TUI attaches",
      );
      const ptyPath = join(workspace.root, "tui-keys.typescript");
      const command = `${OPENCODE_BIN} --server ${serve.url} --session ${created.sessionID!}`;
      const child: ChildProcess = spawn("script", ["-qec", command, ptyPath], {
        cwd: workspace.project,
        env: workspaceEnv(workspace, {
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
      const answered = () =>
        readProbe(probeLog).some(
          (record) => record.ev === "form_state" && record.state?.status === "answered",
        );
      try {
        await waitFor(
          () => {
            const failed = childError();
            if (failed !== undefined) throw failed;
            const text = ptyText(ptyPath);
            return (
              text.includes("Which format?") &&
              text.includes("1. JSON") &&
              text.includes("enter submit")
            );
          },
          60_000,
          "TUI rendering the hydrated form with options",
        );
        const rendered = ptyText(ptyPath);
        expect(rendered).toContain("1. JSON");
        expect(rendered).toContain("2. YAML");
        expect(rendered).toContain("Type your own answer");
        expect(rendered).toContain("enter submit");
        // Enter submits the highlighted (first) option.
        child.stdin?.write("\r");
        await waitFor(() => answered(), 30_000, "form answered via TUI Enter key");
        const answerRecord = readProbe(probeLog).find(
          (record) => record.ev === "form_state" && record.state?.status === "answered",
        );
        expect(JSON.stringify(answerRecord?.state?.answer)).toContain("json");
      } finally {
        child.kill("SIGTERM");
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
    },
    300_000,
  );

  (hasBinary && hasPty ? it : it.skip)(
    "session switch away and back: pending form re-renders on reconnect and Enter answers it",
    async () => {
      const workspace = createWorkspace("form-visibility-tui-switch-");
      workspaces.push(workspace);
      const { serve, probeLog } = await bootServe(workspace, 0);
      const created = await waitForRecord(
        probeLog,
        (record) => record.ev === "form_created",
        "probe creating the form before the TUI attaches",
      );
      const sessionA = created.sessionID!;
      const otherResponse = await fetch(`${serve.url}/api/session`, {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ title: "other-session" }),
      });
      expect(otherResponse.status).toBeLessThan(300);
      const otherBody = (await otherResponse.json()) as {
        readonly data?: { readonly id?: string };
        readonly id?: string;
      };
      const sessionB = otherBody.data?.id ?? otherBody.id;
      expect(typeof sessionB).toBe("string");

      const spawnTui = (
        sessionID: string,
        ptyPath: string,
      ): { readonly child: ChildProcess; readonly error: () => Error | undefined } => {
        const child: ChildProcess = spawn(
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
        child.stdout?.on("data", () => undefined);
        child.stderr?.on("data", () => undefined);
        return { child, error: trackSpawnError(child) };
      };
      const stopTui = async (child: ChildProcess): Promise<void> => {
        child.kill("SIGTERM");
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      };
      const checkSpawn = (failure: () => Error | undefined): void => {
        const failed = failure();
        if (failed !== undefined) throw failed;
      };
      const dockVisible = (ptyPath: string): boolean => {
        const text = ptyText(ptyPath);
        return text.includes("Which format?") && text.includes("1. JSON");
      };
      const answered = () =>
        readProbe(probeLog).some(
          (record) => record.ev === "form_state" && record.state?.status === "answered",
        );

      // Attach to A: dock renders. Switch away (fresh TUI on B): no dock.
      // Switch back (fresh TUI on A): dock re-renders, Enter answers.
      const ptyA1 = join(workspace.root, "tui-switch-a1.typescript");
      const tuiA1 = spawnTui(sessionA, ptyA1);
      try {
        await waitFor(
          () => {
            checkSpawn(tuiA1.error);
            return dockVisible(ptyA1);
          },
          60_000,
          "dock rendering on session A",
        );
      } finally {
        await stopTui(tuiA1.child);
      }

      const ptyB = join(workspace.root, "tui-switch-b.typescript");
      const tuiB = spawnTui(sessionB!, ptyB);
      try {
        await waitFor(
          () => {
            checkSpawn(tuiB.error);
            return openedSession(ptyB, "other-session");
          },
          60_000,
          "TUI opening the other session",
        );
        // The window title can precede the first full draw; let it settle so
        // the absence check below looks at a drawn session.
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        expect(ptyText(ptyB)).not.toContain("Which format?");
      } finally {
        await stopTui(tuiB.child);
      }

      const ptyA2 = join(workspace.root, "tui-switch-a2.typescript");
      const tuiA2 = spawnTui(sessionA, ptyA2);
      try {
        await waitFor(
          () => {
            checkSpawn(tuiA2.error);
            return dockVisible(ptyA2);
          },
          60_000,
          "dock re-rendering back on session A",
        );
        tuiA2.child.stdin?.write("\r");
        await waitFor(() => answered(), 30_000, "form answered after switching back");
        const answerRecord = readProbe(probeLog).find(
          (record) => record.ev === "form_state" && record.state?.status === "answered",
        );
        expect(JSON.stringify(answerRecord?.state?.answer)).toContain("json");
      } finally {
        await stopTui(tuiA2.child);
      }
    },
    300_000,
  );

  (hasBinary ? it : it.skip)(
    "two-server topology (#49269): session is shared via DB, but form.created and the form itself never reach the other server",
    async () => {
      const workspace = createWorkspace("form-visibility-two-server-");
      workspaces.push(workspace);
      // Shared background service (--service, registers itself) and a
      // plain sidecar-style serve, both over the same workspace DB/env -
      // the Desktop-managed-WSL topology from upstream issue #49269.
      const shared = await startServe(
        workspace,
        0,
        {},
        { service: true },
      );
      serves.push(shared);
      const sidecar = await startServe(workspace, 0);
      serves.push(sidecar);

      const registration = join(workspace.state, "opencode", "service.json");
      const endpoint = await Service.discover({ file: registration });
      expect(endpoint).toBeDefined();
      expect(endpoint!.url).toContain(`:${shared.port}`);
      const clientA = OpenCode.make({
        baseUrl: endpoint!.url,
        headers: Service.headers(endpoint!),
      });
      const clientB = OpenCode.make({
        baseUrl: sidecar.url,
        headers: Service.headers({
          url: sidecar.url,
          auth: { type: "basic", username: "opencode", password: "w7-test-pw" },
        }),
      });

      const session = await clientA.session.create({
        title: "two-server-form",
        location: { directory: workspace.project },
      });
      const sessionID = session.id;

      const firstFormEvent = async (
        client: typeof clientA,
        ms: number,
      ): Promise<unknown> => {
        const events = client.event.subscribe({ types: ["form.created"] });
        const next = (async () => {
          for await (const event of events) {
            const record = event as { readonly type?: string };
            if (record.type === "form.created") return event;
          }
          return undefined;
        })();
        return Promise.race([
          next,
          new Promise((resolve) => setTimeout(() => resolve(undefined), ms)),
        ]);
      };
      const onShared = firstFormEvent(clientA, 15_000);
      const onSidecar = firstFormEvent(clientB, 15_000);

      const form = await clientA.session.form.create({
        sessionID,
        title: "Topology question?",
        metadata: { kind: "question" },
        fields: [
          {
            key: "q0",
            type: "string",
            title: "Which format?",
            required: true,
            custom: true,
            options: [{ value: "json", label: "JSON" }],
          } as never,
        ],
      });

      const sharedEvent = (await onShared) as {
        type?: string;
        location?: { directory?: string };
        data?: { form?: { id?: string } };
      } | undefined;
      expect(sharedEvent?.type).toBe("form.created");
      expect(sharedEvent?.data?.form?.id).toBe(form.id);
      expect(sharedEvent?.location?.directory).toBe(workspace.project);

      // The sidecar shares the database but not the event bus: no live
      // event arrives. Sessions cross via DB; forms do not cross at all
      // (process-local state) - the sidecar cannot even list this form.
      expect(await onSidecar).toBeUndefined();
      const sessionOnSidecar = await clientB.session.get({ sessionID });
      expect(sessionOnSidecar.id).toBe(sessionID);
      const listedOnSidecar = await clientB.session.form.list({ sessionID });
      expect(listedOnSidecar.map((entry) => entry.id)).not.toContain(form.id);
    },
    300_000,
  );
});
