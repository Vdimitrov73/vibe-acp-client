/**
 * Shared harness for the w7 integration tests that boot a real OpenCode
 * v2 server and (for the loading suite) a real TUI under a pty.
 *
 * Everything is isolated: a throwaway workspace under the OS temp directory, an
 * OPENCODE_CONFIG_DIR per workspace, OPENCODE_DB as a file path, and the three
 * XDG roots redirected. The user's global config is never read or written. No
 * model prompt is ever sent: the only commands are `serve`, `api`-free client
 * calls and the TUI itself.
 *
 * `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=true` is set on every invocation
 * (the /mnt/c checkout makes config watchers hit their 10 s subscribe
 * timeout), and every child is bounded: serve gets a SIGTERM/SIGKILL stop, the
 * pty run is wrapped in `timeout`.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Repo root (this file lives in opencode-vibe-provider/tests/helpers). */
export const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
export const PROVIDER_DIR = join(REPO_ROOT, "opencode-vibe-provider");

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function npmOpenCodeSibling(shimPath: string): string | undefined {
  const sibling = join(
    dirname(shimPath),
    "node_modules",
    "@opencode",
    "cli",
    "bin",
    "opencode.exe",
  );
  return isFile(sibling) ? sibling : undefined;
}

function resolveWindowsConfiguredBinary(candidate: string): string {
  if (process.platform !== "win32") return candidate;
  const extension = extname(candidate).toLowerCase();
  const isShim =
    extension === "" ||
    extension === ".ps1" ||
    extension === ".cmd" ||
    extension === ".bat";
  if (!isShim) return candidate;
  const sibling = npmOpenCodeSibling(candidate);
  if (sibling !== undefined) return sibling;
  throw new Error(
    `OPENCODE_TEST_BIN resolves to Windows shell shim "${candidate}", which Node cannot spawn with shell:false. ` +
      `Point OPENCODE_TEST_BIN at the native executable instead ` +
      `(npm install location: "${join(
        dirname(candidate),
        "node_modules",
        "@opencode",
        "cli",
        "bin",
        "opencode.exe",
      )}").`,
  );
}

function findOpencodeOnPath(): string | undefined {
  const pathValue = process.env["PATH"] ?? process.env["Path"] ?? "";
  for (const directory of pathValue.split(delimiter)) {
    if (directory.length === 0) continue;
    const base = join(directory, "opencode");
    if (process.platform !== "win32") {
      try {
        if (!statSync(base).isFile()) continue;
        accessSync(base, constants.X_OK);
        return base;
      } catch {
        continue;
      }
    }
    // On Windows prefer the native .exe; never return the extensionless
    // POSIX shell shim npm also writes next to opencode.cmd/opencode.ps1.
    const exe = `${base}.exe`;
    if (isFile(exe)) return exe;
    const extensions = (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
      .split(";")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .filter((entry) => {
        const lower = entry.toLowerCase();
        return lower !== ".exe" && lower !== ".ps1";
      });
    for (const extension of extensions) {
      const shim = `${base}${extension}`;
      if (!isFile(shim)) continue;
      const sibling = npmOpenCodeSibling(shim);
      if (sibling !== undefined) return sibling;
    }
  }
  return undefined;
}

const CONFIGURED_OPENCODE = process.env["OPENCODE_TEST_BIN"]?.trim();
export const OPENCODE_BIN =
  CONFIGURED_OPENCODE !== undefined && CONFIGURED_OPENCODE.length > 0
    ? resolveWindowsConfiguredBinary(CONFIGURED_OPENCODE)
    : findOpencodeOnPath() ?? "opencode";
export const TMP_ROOT = tmpdir();
/** Fixed test server password: Basic auth `opencode:<password>`. */
export const SERVER_PASSWORD = "w7-test-pw";

export interface Workspace {
  readonly root: string;
  readonly project: string;
  readonly home: string;
  readonly config: string;
  readonly data: string;
  readonly cache: string;
  readonly state: string;
  readonly database: string;
}

export interface ServeHandle {
  readonly child: ChildProcess;
  readonly url: string;
  readonly port: number;
  readonly logPath: string;
  readonly output: () => string;
}

export interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Creates the isolated directory layout and a git-initialised project. */
export function createWorkspace(name: string): Workspace {
  const root = mkdtempSync(join(TMP_ROOT, `${name}-`));
  const workspace: Workspace = {
    root,
    project: join(root, "proj"),
    home: join(root, "home"),
    config: join(root, "cfg"),
    data: join(root, "data"),
    cache: join(root, "cache"),
    state: join(root, "state"),
    database: join(root, "opencode.db"),
  };
  for (const dir of [
    workspace.project,
    workspace.home,
    join(workspace.home, "AppData", "Roaming"),
    join(workspace.home, "AppData", "Local"),
    workspace.config,
    workspace.data,
    workspace.cache,
    workspace.state,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  // v2 resolves a project location from a VCS root.
  const git = spawnSync("git", ["init", "-q"], {
    cwd: workspace.project,
    encoding: "utf8",
  });
  if (git.status !== 0) {
    throw new Error(`git init failed: ${git.stderr}`);
  }
  return workspace;
}

export function removeWorkspace(workspace: Workspace): void {
  rmSync(workspace.root, { recursive: true, force: true });
}

/** Full env isolation for every opencode/pty invocation. */
export function workspaceEnv(
  workspace: Workspace,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const basePath = process.env["PATH"] ?? "";
  const pathWithOpencode =
    OPENCODE_BIN === "opencode"
      ? basePath
      : `${dirname(OPENCODE_BIN)}${delimiter}${basePath}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: workspace.home,
    USERPROFILE: workspace.home,
    APPDATA: join(workspace.home, "AppData", "Roaming"),
    LOCALAPPDATA: join(workspace.home, "AppData", "Local"),
    OPENCODE_CONFIG_DIR: workspace.config,
    OPENCODE_DB: workspace.database,
    XDG_DATA_HOME: workspace.data,
    // Service registration (service.json) lives under XDG state: isolate
    // it per workspace or --service serves overwrite the real registry.
    XDG_STATE_HOME: workspace.state,
    XDG_CACHE_HOME: workspace.cache,
    OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "true",
    OPENCODE_SERVER_PASSWORD: SERVER_PASSWORD,
    // The CLI prefers OPENCODE_PASSWORD; pin it too so an ambient value in the
    // surrounding shell cannot leak a wrong credential into these tests.
    OPENCODE_PASSWORD: SERVER_PASSWORD,
    PATH: pathWithOpencode,
    ...extra,
  };
  delete env["OPENCODE_SESSION_ID"];
  delete env["OPENCODE"];
  delete env["OPENCODE_TERMINAL"];
  return env;
}

/** Basic auth for `@opencode/client` (raw curl gets 401, as in research/rpc.md). */
export function authHeaders(): Record<string, string> {
  return {
    authorization: `Basic ${Buffer.from(`opencode:${SERVER_PASSWORD}`).toString("base64")}`,
  };
}

/**
 * Removes every password variable so a child behaves as if no server password
 * were configured anywhere (v2 then generates a random one for `serve` and
 * the CLI reports "requires a password"). Used to pin the auth contract.
 */
export function stripPasswords(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  delete copy["OPENCODE_SERVER_PASSWORD"];
  delete copy["OPENCODE_PASSWORD"];
  return copy;
}

/**
 * The OpenCode major version this plugin supports: any v2 release (the V2
 * plugin API), on both host connections (Windows and Debian WSL). v1 has no V2
 * plugin API and v3 is unverified, so both are rejected.
 */
export const SUPPORTED_MAJOR = 2;

/**
 * Major component of a bare `X.Y.Z` version, or null when the string is not a
 * three-part version. A pre-release/build suffix (`2.5.0-beta.1`) is ignored.
 */
export function majorVersion(version: string): number | null {
  const match = /^(\d+)\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.exec(version.trim());
  const major = match?.[1];
  return major === undefined ? null : Number(major);
}

/**
 * Major component of `opencode --version` output (`opencode v2.4.5`), or null
 * when the output is not an `opencode vX.Y.Z` line.
 */
export function opencodeMajorOf(versionOutput: string): number | null {
  const match = /^opencode v(\S+)$/.exec(versionOutput.trim());
  const reported = match?.[1];
  return reported === undefined ? null : majorVersion(reported);
}

/**
 * The version the installed binary reports.
 *
 * The host updates the binary in place (2.4.1 -> 2.4.5 on 2026-12-05) and the
 * user runs two connections with independent binaries, so the live suites
 * assert the runtime they actually exercised instead of a literal pin. The
 * supported range is any major version 2 (SUPPORTED_MAJOR) rather than one
 * release; see docs/vibe-provider.md.
 */
export function binaryVersion(): string {
  const result = spawnSync(OPENCODE_BIN, ["--version"], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`opencode --version failed: ${result.stderr}`);
  }
  const match = /^opencode v(\S+)$/.exec(result.stdout.trim());
  if (match === null || match[1] === undefined) {
    throw new Error(`unexpected opencode --version output: ${result.stdout}`);
  }
  return match[1];
}

export function runCommand(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs?: number },
): Promise<CommandResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`command timed out: ${command} ${args.join(" ")}\n${stderr}`));
    }, options.timeoutMs ?? 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resume) => {
      setTimeout(resume, 100);
    });
  }
  throw new Error(`timed out waiting for ${what}`);
}

export function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as T);
}

export function md5Of(path: string): string {
  return existsSync(path) ? createHash("md5").update(readFileSync(path)).digest("hex") : "absent";
}

/** Whether the pty typescript holds at least `min` bytes (the renderer writes lazily). */
export function ptyHasData(path: string, min = 1_000): boolean {
  return existsSync(path) && statSync(path).size >= min;
}

/**
 * Normalises an OpenTUI pty typescript into readable text.
 *
 * The renderer emits one escape-framed run per word, so a raw substring search
 * for a panel sentence fails even when the panel rendered. Cursor moves become
 * spaces, then every remaining CSI/OSC sequence is stripped.
 */
export function ptyText(path: string): string {
  if (!existsSync(path)) return "";
  let text = readFileSync(path, "utf8");
  text = text.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "");
  text = text.replace(/\u001b\[\d+;\d+[Hf]/g, " ");
  text = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
  return text.replace(/[ \t]+/g, " ");
}

function tailOf(text: string, maxChars = 2_000): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "(no serve output)";
  if (trimmed.length <= maxChars) return trimmed;
  return `...[truncated]\n${trimmed.slice(-maxChars)}`;
}

/** Last bytes of a serve child's log/output, capped for concise failures. */
export function serveLogTail(serve: ServeHandle, maxChars = 2_000): string {
  let text = "";
  try {
    if (existsSync(serve.logPath)) text = readFileSync(serve.logPath, "utf8");
  } catch {
    // Fall back to the in-memory capture below.
  }
  if (text.trim().length === 0) text = serve.output();
  return tailOf(text, maxChars);
}

export function withServeTail(error: unknown, serve: ServeHandle): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(
    `${message}\n--- serve output tail ---\n${serveLogTail(serve)}`,
    error instanceof Error ? { cause: error } : undefined,
  );
}

/** Tracks an asynchronous child `error` event without leaving it unhandled. */
export function trackSpawnError(child: ChildProcess): () => Error | undefined {
  let failure: Error | undefined;
  child.once("error", (error) => {
    failure = error;
  });
  return () => failure;
}

const PORT_IN_USE = /\bIs port \d+ in use\?/i;
const LISTENING_PORT = /server listening on\s+https?:\/\/[^:\s/]+:(\d+)/i;
let serveLogCounter = 0;

async function startServeOnce(
  workspace: Workspace,
  port: number,
  env: Readonly<Record<string, string>>,
  options: { readonly password?: boolean; readonly service?: boolean },
): Promise<ServeHandle> {
  const logTag = port > 0 ? String(port) : `auto-${(serveLogCounter += 1)}`;
  const logPath = join(workspace.root, `serve-${logTag}.log`);
  try {
    rmSync(logPath, { force: true });
  } catch {
    // Best effort: the log is diagnostic only.
  }
  const fullEnv = workspaceEnv(workspace, env);
  const child = spawn(
    OPENCODE_BIN,
    [
      "serve",
      "--port",
      String(port),
      "--hostname",
      "127.0.0.1",
      ...(options.service === true ? ["--service"] : []),
    ],
    {
      cwd: workspace.project,
      env:
        options.password === false ? stripPasswords(fullEnv) : fullEnv,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let spawnError: Error | undefined;
  child.once("error", (error) => {
    spawnError = error;
  });
  let output = "";
  const appendOutput = (text: string): void => {
    output += text;
    try {
      appendFileSync(logPath, text);
    } catch {
      // The in-memory capture still carries diagnostics.
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    appendOutput(chunk.toString("utf8"));
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    appendOutput(chunk.toString("utf8"));
  });

  let resolvedPort = port > 0 ? port : undefined;
  const urlOf = (resolved: number): string => `http://127.0.0.1:${resolved}`;
  const failSpawn = (): never => {
    child.kill("SIGKILL");
    const detail = spawnError?.message ?? "unknown spawn error";
    throw new Error(
      `failed to spawn ${OPENCODE_BIN} serve on port ${port > 0 ? port : "auto"}: ${detail}\n` +
        `--- serve output tail ---\n${tailOf(output)}`,
      spawnError === undefined ? undefined : { cause: spawnError },
    );
  };
  const deadline = Date.now() + 60_000;
  let lastError = "no attempt";
  while (Date.now() < deadline) {
    if (spawnError !== undefined) failSpawn();
    if (PORT_IN_USE.test(output)) {
      child.kill("SIGKILL");
      throw new Error(
        `serve failed on port ${port}: port in use\n--- serve output tail ---\n${tailOf(output)}`,
      );
    }
    if (resolvedPort === undefined) {
      const match = LISTENING_PORT.exec(output);
      const parsed = match?.[1] === undefined ? NaN : Number(match[1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65_535) {
        resolvedPort = parsed;
      }
    }
    if (resolvedPort !== undefined) {
      const url = urlOf(resolvedPort);
      try {
        // 401 is a healthy answer: the listener exists and auth is enforced.
        const response = await fetch(`${url}/api/plugin`);
        if (response.status > 0) {
          return { child, url, port: resolvedPort, logPath, output: () => output };
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    if (spawnError !== undefined) failSpawn();
    await new Promise<void>((resume) => {
      setTimeout(resume, 250);
    });
  }
  child.kill("SIGKILL");
  const target =
    resolvedPort === undefined ? `port auto (${port})` : `on ${urlOf(resolvedPort)}`;
  throw new Error(
    `serve did not answer ${target}: ${lastError}\n--- serve output tail ---\n${tailOf(output)}`,
  );
}

/**
 * Starts `opencode serve` and waits for the listener to answer. The default
 * uses `--port 0`: OpenCode binds an OS-assigned free loopback port (avoiding
 * Windows Hyper-V/WSL excluded ranges) and the actual port is read from its
 * listening line. If an explicit port reports in use, retries once on port 0.
 */
export async function startServe(
  workspace: Workspace,
  port?: number,
  env: Readonly<Record<string, string>> = {},
  options: { readonly password?: boolean; readonly service?: boolean } = {},
): Promise<ServeHandle> {
  const requested = port ?? 0;
  try {
    return await startServeOnce(workspace, requested, env, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (requested > 0 && PORT_IN_USE.test(message)) {
      return await startServeOnce(workspace, 0, env, options);
    }
    throw error;
  }
}

/** SIGTERM, bounded wait, then SIGKILL; never leaves an orphan. */
export async function stopServe(
  handle: ServeHandle,
  timeoutMs = 20_000,
): Promise<void> {
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) return;
  const exited = new Promise<void>((resolvePromise) => {
    handle.child.once("exit", () => resolvePromise());
  });
  handle.child.kill("SIGTERM");
  await Promise.race([
    exited,
    new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, timeoutMs);
    }),
  ]);
  if (handle.child.exitCode === null && handle.child.signalCode === null) {
    handle.child.kill("SIGKILL");
    await exited;
  }
}

/** True when nothing answers on the port any more. */
export async function portIsClosed(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/api/plugin`, {
      signal: AbortSignal.timeout(2_000),
    });
    return false;
  } catch {
    return true;
  }
}

/**
 * Runs the real TUI inside a bounded pty (`script -qec`), as locked by
 * research/tui-api.md (f). The pty typescript is the rendering evidence.
 */
export async function runPtyTui(
  workspace: Workspace,
  serverUrl: string,
  sessionId: string,
  options: {
    readonly ptyPath: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutSeconds?: number;
  },
): Promise<CommandResult> {
  if (process.platform === "win32") {
    throw new Error("runPtyTui requires POSIX script(1)/timeout and is unsupported on win32");
  }
  const command = `${OPENCODE_BIN} --server ${serverUrl} --session ${sessionId}`;
  return runCommand(
    "timeout",
    ["--signal=TERM", String(options.timeoutSeconds ?? 40), "script", "-qec", command, options.ptyPath],
    {
      cwd: workspace.project,
      env: workspaceEnv(workspace, {
        TERM: "xterm-256color",
        COLUMNS: "120",
        LINES: "40",
        OTUI_DUMP_CAPTURES: "true",
        ...options.env,
      }),
      timeoutMs: ((options.timeoutSeconds ?? 40) + 30) * 1_000,
    },
  );
}
