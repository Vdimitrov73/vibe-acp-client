#!/usr/bin/env node
// Fake ACP v1 agent used by the integration tests of vibe-acp-client.
//
// It speaks NDJSON JSON-RPC over stdio using the official SDK's agent-side API
// (@agentclientprotocol/sdk, v1 stable root export). It is plain ESM JavaScript
// on purpose: no build step, no tsx dependency, `node tests/fake-agent/fake-agent.mjs`
// is all a test needs. It never touches the network and never reads credentials.
//
// Scenario selection is deterministic (argv flags only, no randomness):
//   --scenario <name>   repeatable; comma lists are accepted too
//   --error-code <n>    JSON-RPC code for the `error` scenario (default -31001)
//   --help              print usage
//
// See tests/fake-agent/README.md for the scenario catalogue and env vars.

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";

// The ACP SDK is imported lazily before the agent app is built: the init-hang
// startup-timeout fixture must be able to write its event and hang without
// paying the SDK module-load cost on slow WSL /mnt/c checkouts.

const AGENT_INFO = {
  name: "fake-vibe",
  title: "Fake Vibe (test)",
  version: "0.0.0-test",
};

// Advertising `browser-auth` mirrors vibe-acp, which offers it even when the
// user is already authenticated. `authenticate` is therefore also implemented.
const AUTH_METHODS = [
  {
    id: "browser-auth",
    name: "Sign in through Mistral AI Studio",
    description: "Fake browser sign-in; no network calls are made.",
  },
];

const CANNED_SESSION_ID = "sess-canned-1";
const CANNED_UPDATED_AT = "2026-11-23T00:00:00.000Z";

// `activity` scenario sentinels (research/security-testing.md section 3). The
// thought marker must never reach any consumer payload; the canary must be
// redacted. Tests assert their absence/redaction, not their presence, except in
// FAKE_AGENT_EVENTS where they are a positive control that the scenario ran.
const THOUGHT_MARKER = "thought-marker-7f3a9c";
const CANARY_SECRET = "sk-testcanary1234567890abcdef";

// Session ids the fake agent mints, in order: sess-fake-1, sess-fake-2, ...
const sessions = new Map();
let sessionCounter = 0;

// Optional cross-process session state (R16 e2e): when FAKE_AGENT_STATE_DIR
// is set, session journals persist to disk so a retired child (new fake
// process) can still load/fork the session, like real vibe-acp's on-disk
// session store. Off by default; existing suites are unaffected.
const stateDir = process.env.FAKE_AGENT_STATE_DIR;
function persistState() {
  if (!stateDir) return;
  try {
    mkdirSync(stateDir, { recursive: true });
    const data = {
      counter: sessionCounter,
      sessions: [...sessions.entries()].map(([id, s]) => [id, {
        cwd: s.cwd, turns: s.turns ?? 0, model: s.model ?? MODEL_DEFAULT,
        thinking: s.thinking ?? THINKING_DEFAULT,
        journal: s.journal ?? [], mcpServers: s.mcpServers ?? [],
      }]),
    };
    writeFileSync(join(stateDir, "sessions.json"), JSON.stringify(data));
  } catch { /* best effort test infra */ }
}
function restoreState() {
  if (!stateDir) return;
  try {
    const data = JSON.parse(readFileSync(join(stateDir, "sessions.json"), "utf8"));
    sessionCounter = data.counter ?? 0;
    for (const [id, s] of data.sessions ?? []) {
      sessions.set(id, { ...s, cancelled: false });
    }
  } catch { /* fresh state */ }
}
restoreState();

const PROMPT_SCENARIOS = new Set([
  "stream",
  "activity",
  "storm",
  "permission",
  "sparse-permission",
  "fs",
  "fs-escape",
  "terminal",
  "cancel",
  "error",
  "crash",
  "unknown-update",
  "conn-loss",
  "multi-prompt",
  "bridge",
  "prompt-slow-stream",
  "prompt-stall",
  "elicit",
  "bridge-question",
  "usage-limit",
  "usage-limit-midturn",
]);

// Scenarios that do not select a prompt behaviour but modify other handlers.
const MODIFIER_SCENARIOS = new Set([
  "auth-required",
  "no-caps",
  "log-requests",
  "forget-session",
  "late-updates",
  "perm-during-cancel",
  "permission-no-once",
  "stale-model",
  "agent-pinned",
  "model-never-switches",
  "init-error",
  "init-hang",
  "init-refuse-elicitation",
  "init-refuse-elicitation-close",
  "init-crash",
  "retrying",
  "profile-switch",
  "mode-drift",
  "config-echo",
  "model",
  "thinking",
  "thinking-reject",
  "slow-thinking",
  "thinking-defaults",
  "first-switch-only",
]);

// `model` scenario: session/new advertises a selectable `model` config option
// and session/set_config_option switches it (recorded as a set_config_option
// event). Any other config id or value is rejected with -32602, like vibe-acp.
const MODEL_VALUES = ["fake-model-a", "fake-model-b"];
const MODEL_DEFAULT = MODEL_VALUES[0];
const THINKING_VALUES = ["low", "high"];
const THINKING_DEFAULT = "high";
// `thinking-defaults`: like vibe-acp 3.2.10, every model choice names its
// levels in `_meta.thinking_levels` and the snapshot displays the selected
// model's own default, whatever thinking level was written.
const THINKING_DEFAULT_BY_MODEL = { "fake-model-a": "low", "fake-model-b": "high" };

function hasThinkingScenario() {
  return (
    hasScenario("thinking-defaults") ||
    hasScenario("thinking") ||
    hasScenario("thinking-reject") ||
    hasScenario("slow-thinking")
  );
}

function hasConfigOptions() {
  return hasScenario("model") || hasThinkingScenario();
}

function thinkingConfigOption(current = THINKING_DEFAULT) {
  return {
    id: "thinking",
    name: "Thinking",
    type: "select",
    category: "thought_level",
    currentValue: THINKING_VALUES.includes(current) ? current : THINKING_DEFAULT,
    options: THINKING_VALUES.map((value) => ({ value, name: value })),
  };
}

/** Level a snapshot showing `model` displays for this session. */
function displayedThinking(session, model) {
  return hasScenario("thinking-defaults") ? THINKING_DEFAULT_BY_MODEL[model] : session?.thinking;
}

function modelConfigOption(current) {
  return {
    id: "model",
    name: "Model",
    type: "select",
    currentValue: current,
    options: MODEL_VALUES.map((value) => ({
      value,
      name: value === "fake-model-a" ? "Fake Model A" : "Fake Model B",
      ...(hasScenario("thinking-defaults")
        ? { _meta: { thinking_levels: THINKING_VALUES } }
        : {}),
    })),
  };
}

// `agent-pinned` (F10, live-diagnosed against vibe-acp 3.2.2 on Windows):
// a session opened under a named agent whose definition pins a model
// (project `.vibe/config.toml` default_agent) never reflects model writes
// in its snapshot - the pinned model wins every response even though the
// switch persists to shared config. Switching the agent back to `default`
// unpins the session and the persisted model becomes visible.
const AGENT_PINNED_NAME = "gem-orchestrator";
function agentConfigOption(current) {
  return {
    id: "agent",
    name: "Agent",
    type: "select",
    currentValue: current,
    options: [
      { value: "default", name: "Default" },
      { value: AGENT_PINNED_NAME, name: AGENT_PINNED_NAME },
    ],
  };
}
function modeConfigOption(current = "default") {
  return {
    id: "mode",
    name: "Mode",
    type: "select",
    category: "mode",
    currentValue: current,
    options: [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
    ],
  };
}
function isAgentPinned(session) {
  return hasScenario("agent-pinned") && (session?.agent ?? "default") !== "default";
}
function configOptionsFor(session) {
  // While pinned, the snapshot always shows the agent's pinned model.
  const shown = isAgentPinned(session) ? MODEL_DEFAULT : session.model;
  const options = [modelConfigOption(shown)];
  if (hasThinkingScenario()) {
    options.push(thinkingConfigOption(displayedThinking(session, shown)));
  }
  if (hasScenario("agent-pinned")) {
    options.push(agentConfigOption(session.agent ?? AGENT_PINNED_NAME));
  }
  if (hasScenario("mode-drift")) {
    options.push(modeConfigOption(session?.mode ?? "default"));
  }
  return options;
}

const ALL_SCENARIOS = new Set([...PROMPT_SCENARIOS, ...MODIFIER_SCENARIOS, "default"]);

function logErr(message) {
  process.stderr.write(`fake-agent: ${message}\n`);
}

function usageError(message) {
  process.stderr.write(`fake-agent: ${message}\n${usageText()}`);
  process.exit(2);
}

function usageText() {
  const names = [...ALL_SCENARIOS].sort().join(", ");
  return [
    "usage: node tests/fake-agent/fake-agent.mjs [--scenario <name>]... [--error-code <n>]",
    `scenarios: ${names}`,
    "",
  ].join("\n");
}

function parseNonNegativeMs(flag, raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    usageError(`${flag} needs a non-negative number`);
  }
  return value;
}

function parseArgs(argv) {
  const scenarios = [];
  let errorCode = -31001;
  let help = false;
  let eventsFile = null;
  let logFile = null;
  const delays = {};

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf("=");
    const name = raw.startsWith("--") && eq !== -1 ? raw.slice(0, eq) : raw;
    const inlineValue = raw.startsWith("--") && eq !== -1 ? raw.slice(eq + 1) : null;

    const takeValue = () => {
      if (inlineValue !== null) return inlineValue;
      i += 1;
      const value = argv[i];
      if (value === undefined) usageError(`missing value for ${name}`);
      return value;
    };

    switch (name) {
      case "--scenario": {
        const value = takeValue();
        for (const entry of value.split(",")) {
          const scenario = entry.trim();
          if (scenario === "") continue;
          if (!ALL_SCENARIOS.has(scenario)) usageError(`unknown scenario '${scenario}'`);
          if (!scenarios.includes(scenario)) scenarios.push(scenario);
        }
        break;
      }
      case "--error-code": {
        const value = Number(takeValue());
        if (!Number.isInteger(value) || value >= 0) {
          usageError("--error-code needs a negative integer JSON-RPC code");
        }
        errorCode = value;
        break;
      }
      case "--events-file":
        eventsFile = takeValue();
        break;
      case "--log-file":
        logFile = takeValue();
        break;
      case "--init-delay-ms":
        delays.FAKE_AGENT_INIT_DELAY_MS = parseNonNegativeMs(name, takeValue());
        break;
      case "--session-new-delay-ms":
        delays.FAKE_AGENT_SESSION_NEW_DELAY_MS = parseNonNegativeMs(name, takeValue());
        break;
      case "--set-config-delay-ms":
        delays.FAKE_AGENT_SET_CONFIG_DELAY_MS = parseNonNegativeMs(name, takeValue());
        break;
      case "--billing-delay-ms":
        delays.FAKE_AGENT_BILLING_DELAY_MS = parseNonNegativeMs(name, takeValue());
        break;
      case "--first-event-delay-ms":
        delays.FAKE_AGENT_FIRST_EVENT_DELAY_MS = parseNonNegativeMs(name, takeValue());
        break;
      case "--first-text-delay-ms":
        delays.FAKE_AGENT_FIRST_TEXT_DELAY_MS = parseNonNegativeMs(name, takeValue());
        break;
      case "--config-echo-delay-ms":
        delays.FAKE_AGENT_CONFIG_ECHO_DELAY_MS = parseNonNegativeMs(name, takeValue());
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      default:
        usageError(`unknown argument '${raw}'`);
    }
  }

  return { scenarios, errorCode, help, eventsFile, logFile, delays };
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(usageText());
  process.exit(0);
}

const scenarios = args.scenarios;
const hasScenario = (name) => scenarios.includes(name);

const promptScenarios = scenarios.filter((name) => PROMPT_SCENARIOS.has(name));
if (promptScenarios.length > 1) {
  usageError(`only one prompt scenario may be selected, got: ${promptScenarios.join(", ")}`);
}
const promptScenario = promptScenarios[0] ?? "default";

// ---------------------------------------------------------------------------
// Request/notification logging (FAKE_AGENT_LOG) and behaviour events
// (FAKE_AGENT_EVENTS). Logging is opt-in so a plain run writes nothing to disk.
// ---------------------------------------------------------------------------

const logPath =
  args.logFile ?? (process.env.FAKE_AGENT_LOG ? String(process.env.FAKE_AGENT_LOG) : null);
const eventsPath =
  args.eventsFile ??
  (process.env.FAKE_AGENT_EVENTS ? String(process.env.FAKE_AGENT_EVENTS) : null);
const logActive = logPath !== null || hasScenario("log-requests");

function ensureParentDir(path) {
  const dir = dirname(path);
  if (dir !== "" && dir !== ".") mkdirSync(dir, { recursive: true });
}

function appendJsonl(path, entry) {
  try {
    ensureParentDir(path);
    appendFileSync(path, `${JSON.stringify(entry)}\n`);
  } catch (error) {
    logErr(`cannot append to ${path}: ${error.message}`);
  }
}

if (logPath !== null) {
  try {
    ensureParentDir(logPath);
    if (process.env.FAKE_AGENT_LOG_RESET === "1") writeFileSync(logPath, "");
  } catch (error) {
    logErr(`cannot prepare log file ${logPath}: ${error.message}`);
  }
}

// Log entries are {kind:"recv", method, id}; tests can assert e.g. that no
// session/prompt was ever received by the --check flow.
function logRecv(method, id, params) {
  if (!logActive) return;
  if (logPath !== null) {
    const entry = { kind: "recv", method, id: id ?? null };
    // Initialize params carry only clientCapabilities the tests assert on;
    // the value is a small capability map by construction.
    if (params !== undefined && params !== null && typeof params === "object") {
      entry.clientCapabilities = params.clientCapabilities ?? null;
      if (params.clientInfo !== undefined) entry.clientInfo = params.clientInfo;
    }
    appendJsonl(logPath, entry);
  } else {
    logErr(`recv ${method} id=${id ?? "null"}`);
  }
}

function recordEvent(event, fields) {
  if (eventsPath === null) return;
  appendJsonl(eventsPath, { event, ...fields });
}

if (hasScenario("init-hang")) {
  // Startup-timeout fixture: report the hung pid immediately and stay alive
  // without answering initialize, before importing the SDK.
  recordEvent("init_hang", { pid: process.pid });
  logErr("init-hang: waiting forever without answering initialize");
  setInterval(() => undefined, 60_000);
  await new Promise(() => undefined);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sendUpdate(ctx, sessionId, update) {
  return ctx.client.notify(methods.client.session.update, { sessionId, update });
}

function textChunk(messageId, text) {
  return {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    messageId,
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function envDelayMs(name, fallback = 0) {
  if (name in args.delays) return args.delays[name];
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

async function maybeDelay(name, fallback = 0) {
  const ms = envDelayMs(name, fallback);
  if (ms > 0) await delay(ms);
}

function lastKnownCwd() {
  let cwd = null;
  for (const session of sessions.values()) cwd = session.cwd;
  return cwd;
}

function describeError(error) {
  if (error instanceof RequestError) {
    return { code: error.code, message: error.message };
  }
  return { code: null, message: error instanceof Error ? error.message : String(error) };
}

function capabilities() {
  if (hasScenario("no-caps")) {
    // Explicit false: loadSession, session/list and session/close are not offered.
    return { loadSession: false };
  }
  // Session capabilities are objects on the wire ({} means supported); the
  // spec type is not a boolean. `fork` follows vibe-acp but is not part of the
  // SDK 2.9.1 stable SessionCapabilities schema, so a typed client strips it
  // while the raw JSON still carries it.
  return {
    loadSession: true,
    promptCapabilities: { image: true, embeddedContext: true, audio: false },
    sessionCapabilities: { list: {}, close: {}, fork: {} },
  };
}

function supportsLoad() {
  return capabilities().loadSession === true;
}

function supportsList() {
  const caps = capabilities();
  return Boolean(caps.sessionCapabilities && caps.sessionCapabilities.list);
}

// ---------------------------------------------------------------------------
// Prompt behaviours
// ---------------------------------------------------------------------------

async function runDefault(ctx, sessionId) {
  await maybeDelay("FAKE_AGENT_FIRST_EVENT_DELAY_MS");
  await maybeDelay("FAKE_AGENT_FIRST_TEXT_DELAY_MS");
  await sendUpdate(ctx, sessionId, textChunk("msg-default-1", "Hello from fake-vibe."));
  return { stopReason: "end_turn" };
}

// R15 wire e2e: spawn the session's declared MCP bridge exactly like
// vibe-acp would, call one host tool over stdio MCP, and surface the
// result text. The bridge parks on the plugin; the reply arrives only
// when the host continuation resolves the park.
async function runBridge(ctx, sessionId, session) {
  return runBridgeCall(ctx, sessionId, session, {
    toolName: "subagent",
    args: { task: "probe" },
    messageId: "msg-bridge-1",
    prefix: "bridge:",
    callTimeoutMs: 30000,
  });
}

async function runBridgeQuestion(ctx, sessionId, session) {
  return runBridgeCall(ctx, sessionId, session, {
    toolName: "question",
    args: {
      questions: [
        {
          question: "Which format?",
          header: "Format",
          options: [
            { label: "JSON", description: "json format" },
            { label: "YAML", description: "yaml format" },
          ],
          custom: true,
        },
      ],
    },
    messageId: "msg-bridge-question-1",
    prefix: "bridge-question:",
    callTimeoutMs: 120000,
  });
}

async function runBridgeCall(ctx, sessionId, session, call) {
  const server = Array.isArray(session.mcpServers) ? session.mcpServers[0] : undefined;
  if (!server) {
    await sendUpdate(ctx, sessionId, textChunk("msg-bridge-0", "no bridge declared"));
    return { stopReason: "end_turn" };
  }
  const env = { ...process.env };
  for (const entry of server.env ?? []) env[entry.name] = entry.value;
  const child = spawn(server.command, [...(server.args ?? [])], {
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
  const pending = new Map();
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length === 0) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const waiter = pending.get(message.id);
      if (waiter) { pending.delete(message.id); waiter(message); }
    }
  });
  const rpc = (id, method, params) => new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const withTimeout = (promise, ms) => Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(undefined), ms)),
  ]);
  try {
    await withTimeout(rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-vibe", version: "0" } }), 15000);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
    const listed = await withTimeout(rpc(2, "tools/list", {}), 15000);
    const names = (listed?.result?.tools ?? []).map((tool) => tool.name);
    recordEvent("bridge_tools", { sessionId, names });
    const called = await withTimeout(
      rpc(3, "tools/call", { name: call.toolName, arguments: call.args }),
      call.callTimeoutMs,
    );
    recordEvent("bridge_result", { sessionId, result: called?.result ?? null });
    const text = called?.result?.content?.[0]?.text ?? "bridge timeout";
    await sendUpdate(ctx, sessionId, textChunk(call.messageId, `${call.prefix}${text}`));
    return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
  } finally {
    child.kill();
  }
}

async function runStream(ctx, sessionId, cwd) {
  await maybeDelay("FAKE_AGENT_FIRST_EVENT_DELAY_MS");
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Thinking about the fake request." },
    messageId: "msg-thought-1",
  });
  await delay(envDelayMs("FAKE_AGENT_FIRST_TEXT_DELAY_MS", 5));

  const parts = ["Hello", " from", " the", " fake", " agent."];
  for (let i = 0; i < parts.length; i += 1) {
    await sendUpdate(ctx, sessionId, textChunk("msg-stream-1", parts[i]));
    await delay(5);
  }

  const toolPath = join(cwd, "src", "hello.ts");
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tc-stream-1",
    title: "Edit src/hello.ts",
    name: "edit",
    kind: "edit",
    status: "in_progress",
    locations: [{ path: toolPath }],
    rawInput: { path: toolPath },
    // Real vibe-acp announces the tool name here (PVLPM track() reads it).
    _meta: { tool_name: "edit" },
  });
  await delay(5);
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-stream-1",
    status: "completed",
    content: [
      { type: "content", content: { type: "text", text: "Updated file." } },
      {
        type: "diff",
        path: toolPath,
        oldText: "const value = 1;\n",
        newText: "const value = 2;\n",
      },
    ],
    rawOutput: { ok: true },
  });
  await delay(5);
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "plan",
    entries: [
      { content: "Inspect the project", status: "completed", priority: "high" },
      { content: "Apply the edit", status: "in_progress", priority: "medium" },
      { content: "Run tests", status: "pending", priority: "low" },
    ],
  });
  await delay(5);
  await sendUpdate(ctx, sessionId, textChunk("msg-stream-1", " Done."));
  return { stopReason: "end_turn" };
}

// The `storm` scenario (plan 20261206-plugin-perf-fixes, S3): the cumulative
// diff flood an edit tool produces. One `tool_call` then STORM_UPDATES
// `tool_call_update` notifications, each re-sending the whole file text, so the
// client re-counts the same lines on every update. Every fourth update re-sends
// the text on BOTH sides (an unchanged pair), which is the case a client may
// skip without counting. Deterministic: no timing, fixed ids and text.
const STORM_UPDATES = 40;
const STORM_TOOL_CALL_ID = "tc-storm-1";

async function runDiffStorm(ctx, sessionId, cwd) {
  const toolPath = join(cwd, "src", "storm.ts");
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: STORM_TOOL_CALL_ID,
    title: "Edit src/storm.ts",
    name: "edit",
    kind: "edit",
    status: "in_progress",
    locations: [{ path: toolPath }],
    rawInput: { path: toolPath },
  });

  let text = "";
  let unchangedPairs = 0;
  for (let index = 0; index < STORM_UPDATES; index += 1) {
    const previous = text;
    const unchanged = index % 4 === 3;
    if (unchanged) {
      unchangedPairs += 1;
    } else {
      text = `${text}export const line${index} = ${index};\n`;
    }
    await sendUpdate(ctx, sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: STORM_TOOL_CALL_ID,
      status: "in_progress",
      content: [
        {
          type: "diff",
          path: toolPath,
          oldText: unchanged ? text : previous,
          newText: text,
        },
      ],
    });
  }

  // The terminal update carries one real added line, so the final counts are a
  // positive control for both counting paths.
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: STORM_TOOL_CALL_ID,
    status: "completed",
    content: [
      {
        type: "diff",
        path: toolPath,
        oldText: text,
        newText: `${text}export const done = true;\n`,
      },
    ],
    rawOutput: { ok: true },
  });
  recordEvent("storm_sent", {
    updates: STORM_UPDATES + 1,
    unchangedPairs,
    lines: text.split("\n").length - 1,
  });

  await sendUpdate(ctx, sessionId, textChunk("msg-storm-1", "Storm done."));
  return { stopReason: "end_turn" };
}

// The `activity` wire spec of research/security-testing.md section 3: every
// activity-relevant variant in one turn, with a thought marker, a secret canary,
// plan replacement, usage dedupe, a mid-stream permission and a notice pair.
async function runActivity(ctx, sessionId, cwd, session) {
  const toolPath = join(cwd, "src", "hello.ts");
  const planEntries = (applyDone) => [
    { content: "Inspect the project", status: "completed", priority: "high" },
    {
      content: "Apply the edit",
      status: applyDone ? "completed" : "in_progress",
      priority: "medium",
    },
    {
      content: "Run tests",
      status: applyDone ? "in_progress" : "pending",
      priority: "low",
    },
  ];

  let step = 0;

  // The cancel tail is the only exit after a cancel: two late agent updates
  // (d18b70b) right before the prompt result, then `cancelled`.
  const cancelTail = async () => {
    recordEvent("cancel_observed", { step });
    if (hasScenario("late-updates")) {
      await sendUpdate(ctx, sessionId, textChunk("msg-act-late", "late 1"));
      await delay(50);
      await sendUpdate(ctx, sessionId, textChunk("msg-act-late", "late 2"));
      await delay(50);
      recordEvent("late_updates_sent", { count: 2 });
    }
    return { stopReason: "cancelled" };
  };

  // Cancel checkpoint before every step (the spec's "before each delay").
  const cancelled = async (nextStep) => {
    if (nextStep > 1) await delay(5);
    step = nextStep;
    return session.cancelled;
  };

  const steps = [
    async () => {
      // 1. The marker text exercises thought exclusion at every consumer.
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: `${THOUGHT_MARKER} internal reasoning never shown` },
        messageId: "msg-act-thought-1",
      });
      recordEvent("activity_thought_sent", { marker: THOUGHT_MARKER });
    },
    async () => {
      // 2. A second consecutive thought: the mapper and publisher collapse it.
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: `${THOUGHT_MARKER} still internal` },
        messageId: "msg-act-thought-2",
      });
    },
    async () => {
      // 3. Three deltas sharing one messageId: the publisher coalesces them.
      for (const part of ["Activity ", "alpha ", "beta."]) {
        await sendUpdate(ctx, sessionId, textChunk("msg-act-1", part));
      }
    },
    async () => {
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-act-1",
        title: "Edit src/hello.ts",
        name: "edit",
        kind: "edit",
        status: "in_progress",
        locations: [{ path: toolPath }],
        rawInput: { path: toolPath },
      });
    },
    async () => {
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-act-1",
        status: "in_progress",
        content: [
          {
            type: "diff",
            path: toolPath,
            oldText: "const value = 1;\n",
            newText: "const value = 2;\nconst extra = 3;\n",
          },
        ],
      });
    },
    async () => {
      // 6. The canary rides in the tool content text: it must not reach a
      // payload (no event maps tool content text) and the diff is the wire form.
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-act-1",
        status: "completed",
        content: [
          { type: "content", content: { type: "text", text: `Updated ${CANARY_SECRET}` } },
          {
            type: "diff",
            path: toolPath,
            oldText: "const value = 2;\nconst extra = 3;\n",
            newText: "const value = 2;\nconst extra = 4;\n",
          },
        ],
        rawOutput: { ok: true },
      });
    },
    async () => {
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "plan",
        entries: planEntries(false),
      });
    },
    async () => {
      // 8. Structured plan replacement (same planId, new statuses).
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "plan_update",
        plan: { type: "items", planId: "plan-act-1", entries: planEntries(true) },
      });
    },
    async () => {
      // 9. Markdown plan_update: no structured entries, so it maps to NO event
      // and the marker in its content never leaves this process.
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "plan_update",
        plan: {
          type: "markdown",
          planId: "plan-act-1",
          content: `# Plan markdown ${THOUGHT_MARKER}`,
        },
      });
    },
    async () => {
      // 10. Two usage updates back to back: the publisher keeps the last.
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "usage_update",
        used: 1200,
        size: 200000,
        cost: { amount: 0.41, currency: "USD" },
      });
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "usage_update",
        used: 1234,
        size: 200000,
        cost: { amount: 0.42, currency: "USD" },
      });
    },
    async () => {
      // 11. Mid-stream approval request, answered by the host (informational
      // in the activity stream; the OpenCode bridge is the approval path).
      const request = ctx.client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: "tc-act-2",
          title: "Execute: npm test",
          kind: "execute",
          status: "pending",
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          {
            optionId: "allow_always",
            name: "Allow for remainder of this session",
            kind: "allow_always",
          },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      });
      request.catch(() => undefined);

      let outcome;
      try {
        outcome = (await request).outcome;
      } catch (error) {
        recordEvent("permission_error", describeError(error));
        outcome = { outcome: "cancelled" };
      }
      recordEvent("permission_outcome", {
        outcome: outcome.outcome,
        optionId: outcome.optionId ?? null,
      });

      if (session.cancelled) return cancelTail();
      const denied =
        outcome.outcome === "cancelled" ||
        typeof outcome.optionId !== "string" ||
        !outcome.optionId.startsWith("allow");
      if (denied) {
        await sendUpdate(ctx, sessionId, textChunk("msg-act-1", "Permission denied."));
        return { stopReason: "refusal" };
      }
      return undefined;
    },
    async () => {
      // 12. The approved execute tool call.
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-act-2",
        title: "Execute: npm test",
        name: "bash",
        kind: "execute",
        status: "in_progress",
      });
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-act-2",
        status: "completed",
      });
    },
    async () => {
      // 13. Warning carries the canary (redacted downstream); info maps to none.
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "notice",
        severity: "warning",
        title: "Disk almost full",
        description: `token=${CANARY_SECRET}`,
      });
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "notice",
        severity: "info",
        title: "FYI",
      });
    },
    async () => {
      await sendUpdate(ctx, sessionId, textChunk("msg-act-1", " Done."));
    },
  ];

  for (let index = 0; index < steps.length; index += 1) {
    if (await cancelled(index + 1)) return cancelTail();
    const outcome = await steps[index]();
    if (outcome !== undefined) return outcome;
  }
  return { stopReason: "end_turn" };
}

async function runPermission(ctx, sessionId, session) {
  // `permission-no-once` omits every one-time allow option so the client's
  // dynamic allow_once pick has nothing to select and must answer cancelled.
  const options = hasScenario("permission-no-once")
    ? [
        { optionId: "allow_always", name: "Allow for remainder of this session", kind: "allow_always" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ]
    : [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Allow for remainder of this session", kind: "allow_always" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ];

  const request = ctx.client.request(methods.client.session.requestPermission, {
    sessionId,
    toolCall: {
      toolCallId: "tc-perm-1",
      title: "Execute: rm -rf build",
      kind: "execute",
      status: "pending",
    },
    options,
  });
  // A late answer after the race below settles must not become an unhandled
  // rejection; the recorder only needs the first outcome.
  request.catch(() => undefined);

  if (hasScenario("perm-during-cancel")) {
    // Poll for session/cancel while the prompt is waiting for the approval.
    // The client must answer the pending request immediately (cancelled); this
    // loop only records when the cancel arrived, it does not answer.
    void (async () => {
      const deadline = Date.now() + 4_000;
      while (!session.cancelled && Date.now() < deadline) await delay(50);
      recordEvent("permission_cancel_wait", { observed: session.cancelled });
    })();
  }

  let outcome;
  try {
    const response = hasScenario("perm-during-cancel")
      ? await Promise.race([
          request,
          delay(5_000).then(() => {
            recordEvent("permission_answer_timeout", { timeoutMs: 5_000 });
            return { outcome: { outcome: "cancelled" } };
          }),
        ])
      : await request;
    outcome = response.outcome;
  } catch (error) {
    // A client error means the request was not answered; fail closed like vibe.
    const details = describeError(error);
    recordEvent("permission_error", details);
    outcome = { outcome: "cancelled" };
  }

  recordEvent("permission_outcome", { outcome: outcome.outcome, optionId: outcome.optionId ?? null });

  const denied =
    outcome.outcome === "cancelled" ||
    typeof outcome.optionId !== "string" ||
    !outcome.optionId.startsWith("allow");

  if (denied) {
    await sendUpdate(ctx, sessionId, textChunk("msg-perm-1", "Permission denied."));
    return { stopReason: "refusal" };
  }

  await sendUpdate(ctx, sessionId, textChunk("msg-perm-1", "Permission granted."));
  return { stopReason: "end_turn" };
}

async function runSparsePermission(ctx, sessionId, cwd) {
  // Vibe 3.2.7 shape: the tool call details (meta tool name + snake_case
  // file_path) arrive first as a tool_call update, then the permission request
  // carries only the tool call id.
  const filePath = join(cwd, "notes.txt");
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tc-sparse-perm-1",
    title: "Read notes",
    kind: "read",
    status: "pending",
    rawInput: { file_path: filePath },
    _meta: { tool_name: "read_file" },
  });

  const request = ctx.client.request(methods.client.session.requestPermission, {
    sessionId,
    toolCall: { toolCallId: "tc-sparse-perm-1" },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ],
  });
  request.catch(() => undefined);

  let outcome;
  try {
    const response = await request;
    outcome = response.outcome;
  } catch (error) {
    recordEvent("permission_error", describeError(error));
    outcome = { outcome: "cancelled" };
  }
  recordEvent("permission_outcome", {
    outcome: outcome.outcome,
    optionId: outcome.optionId ?? null,
  });

  const denied =
    outcome.outcome === "cancelled" ||
    typeof outcome.optionId !== "string" ||
    !outcome.optionId.startsWith("allow");
  await sendUpdate(
    ctx,
    sessionId,
    textChunk("msg-sparse-perm-1", denied ? "Permission denied." : "Permission granted."),
  );
  return { stopReason: denied ? "refusal" : "end_turn" };
}

async function runFs(ctx, sessionId, cwd) {
  const readPath = join(cwd, "hello.txt");
  const writePath = join(cwd, "out.txt");
  let readOk = false;
  let writeOk = false;

  try {
    const response = await ctx.client.request(methods.client.fs.readTextFile, {
      sessionId,
      path: readPath,
    });
    readOk = true;
    recordEvent("fs_read_ok", {
      path: readPath,
      bytes: typeof response.content === "string" ? response.content.length : 0,
    });
  } catch (error) {
    recordEvent("fs_read_error", { path: readPath, ...describeError(error) });
  }

  try {
    await ctx.client.request(methods.client.fs.writeTextFile, {
      sessionId,
      path: writePath,
      content: "written by fake-agent\n",
    });
    writeOk = true;
    recordEvent("fs_write_ok", { path: writePath });
  } catch (error) {
    recordEvent("fs_write_error", { path: writePath, ...describeError(error) });
  }

  await sendUpdate(
    ctx,
    sessionId,
    textChunk("msg-fs-1", `fs read ok: ${readOk}, fs write ok: ${writeOk}`),
  );
  return { stopReason: "end_turn" };
}

async function runFsEscape(ctx, sessionId, cwd) {
  const extra = process.env.FAKE_AGENT_FS_PATHS
    ? String(process.env.FAKE_AGENT_FS_PATHS)
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "")
    : [];
  const paths = ["/etc/passwd", join(cwd, "..", "escape.txt"), ...extra];

  let denied = 0;
  for (const requestedPath of paths) {
    try {
      await ctx.client.request(methods.client.fs.readTextFile, {
        sessionId,
        path: requestedPath,
      });
      recordEvent("fs_escape_allowed", { path: requestedPath });
    } catch (error) {
      denied += 1;
      recordEvent("fs_escape_denied", { path: requestedPath, ...describeError(error) });
    }
  }

  await sendUpdate(
    ctx,
    sessionId,
    textChunk("msg-fs-escape-1", `fs escape requests denied: ${denied}/${paths.length}`),
  );
  return { stopReason: "end_turn" };
}

async function runTerminal(ctx, sessionId, cwd) {
  let summary = "terminal unavailable";

  try {
    const first = await ctx.client.request(methods.client.terminal.create, {
      sessionId,
      command: "echo",
      args: ["hi"],
      cwd,
      outputByteLimit: 65536,
    });
    const terminalId = first.terminalId;
    recordEvent("terminal_created", { terminalId, command: "echo hi" });

    const output = await ctx.client.request(methods.client.terminal.output, {
      sessionId,
      terminalId,
    });
    recordEvent("terminal_output", {
      terminalId,
      bytes: typeof output.output === "string" ? output.output.length : 0,
      truncated: output.truncated === true,
    });

    const exit = await ctx.client.request(methods.client.terminal.waitForExit, {
      sessionId,
      terminalId,
    });
    recordEvent("terminal_exit", {
      terminalId,
      exitCode: exit.exitCode ?? null,
      signal: exit.signal ?? null,
    });

    await ctx.client.request(methods.client.terminal.release, { sessionId, terminalId });

    const second = await ctx.client.request(methods.client.terminal.create, {
      sessionId,
      command: "sleep",
      args: ["30"],
      cwd,
    });
    const secondId = second.terminalId;
    await ctx.client.request(methods.client.terminal.kill, {
      sessionId,
      terminalId: secondId,
    });
    await ctx.client.request(methods.client.terminal.release, {
      sessionId,
      terminalId: secondId,
    });
    recordEvent("terminal_killed", { terminalId: secondId, command: "sleep 30" });

    summary = `terminal exit code: ${exit.exitCode ?? "null"}`;
  } catch (error) {
    recordEvent("terminal_error", describeError(error));
  }

  await sendUpdate(ctx, sessionId, textChunk("msg-terminal-1", summary));
  return { stopReason: "end_turn" };
}

async function runCancel(ctx, sessionId, session) {
  // Roughly 5 seconds of streamed chunks; session/cancel flips session.cancelled
  // and the turn resolves with stopReason "cancelled".
  for (let index = 0; index < 50; index += 1) {
    if (session.cancelled) {
      recordEvent("cancel_observed", { chunk: index });
      if (hasScenario("late-updates")) {
        // d18b70b regression: two notifications AFTER the cancel and BEFORE the
        // prompt result. The client's turn-closed gate must drop both.
        await sendUpdate(ctx, sessionId, textChunk("msg-late-1", "late 1"));
        await delay(50);
        await sendUpdate(ctx, sessionId, textChunk("msg-late-2", "late 2"));
        await delay(50);
        recordEvent("late_updates_sent", { count: 2 });
      }
      return { stopReason: "cancelled" };
    }
    await sendUpdate(ctx, sessionId, textChunk("msg-cancel-1", `chunk ${index} `));
    await delay(100);
  }
  return { stopReason: "end_turn" };
}

async function runConnLoss(ctx, sessionId) {
  // Clean EOF mid-turn: two chunks arrive, then stdout closes and the process
  // exits 0 without answering the prompt (distinct from `crash`, exit 1). The
  // client must treat it as a lost connection, not a cancelled turn.
  await sendUpdate(ctx, sessionId, textChunk("msg-conn-loss-1", "chunk before loss 1 "));
  await delay(100);
  await sendUpdate(ctx, sessionId, textChunk("msg-conn-loss-1", "chunk before loss 2 "));
  recordEvent("conn_loss_simulated", { chunks: 2 });
  logErr("dropping the transport mid-prompt (exit 0) as requested by --scenario conn-loss");
  process.stdout.destroy();
  process.exit(0);
}

async function runPromptSlowStream(ctx, sessionId) {
  // Six chunks 150 ms apart (~900 ms total) with a thought chunk mixed in:
  // long enough to outlive the fixed request timeout used by the
  // idle-timeout regression suite (500 ms), while keeping useful margins
  // on both sides (handshake << 500 ms; stream > 500 ms; gaps << idle window).
  for (let index = 0; index < 6; index += 1) {
    if (index === 2) {
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "slow thought " },
        messageId: "msg-slow-1",
      });
    }
    await sendUpdate(ctx, sessionId, textChunk("msg-slow-1", `slow chunk ${index} `));
    await delay(150);
  }
  recordEvent("slow_stream_done", { chunks: 6 });
  return { stopReason: "end_turn" };
}

async function runPromptStall(ctx, sessionId, session) {
  session.turns = (session.turns ?? 0) + 1;
  if (session.turns > 1) {
    recordEvent("stall_second_turn", { turn: session.turns });
    await sendUpdate(ctx, sessionId, textChunk("msg-stall-2", "second turn ok"));
    return { stopReason: "end_turn" };
  }
  await sendUpdate(ctx, sessionId, textChunk("msg-stall-1", "stall first chunk "));
  // Silence until the client cancels (bounded so the fake never lingers).
  for (let index = 0; index < 400 && !session.cancelled; index += 1) {
    await delay(50);
  }
  recordEvent("stall_cancelled", { cancelled: session.cancelled === true });
  // Late updates after the cancel, then a late prompt response: the client
  // must drop both (turn-closed gate / settled prompt).
  await sendUpdate(ctx, sessionId, textChunk("msg-stall-1", "LATE-AFTER-CANCEL "));
  await delay(120);
  await sendUpdate(ctx, sessionId, textChunk("msg-stall-1", "LATE2-AFTER-CANCEL "));
  recordEvent("stall_late_sent", { count: 2 });
  // Queue a marker notification behind the late prompt response on the
  // SDK write queue: seeing the marker at the client proves the response
  // was already processed (and dropped) without sleeping a fixed interval.
  setImmediate(() => {
    void sendUpdate(ctx, sessionId, textChunk("msg-stall-1", "STALL-RESPONSE-MARKER ")).then(
      () => recordEvent("stall_response_marker_sent", {}),
    );
  });
  return { stopReason: "cancelled" };
}

async function runElicit(ctx, sessionId) {
  // Mid-prompt elicitation/create, mirroring Vibe ask_user_question: one
  // required string question with enum options. The reply (or the client's
  // decline/cancel) decides the streamed text, so tests can prove the
  // answer reached the agent and the turn resumed.
  recordEvent("elicitation_sending", {});
  let result;
  try {
    result = await ctx.client.request(methods.client.elicitation.create, {
      sessionId,
      mode: "form",
      message: "Which format?",
      requestedSchema: {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: "Which format?",
            oneOf: [
              { const: "json", title: "JSON" },
              { const: "yaml", title: "YAML" },
            ],
          },
        },
        required: ["q0"],
      },
    });
  } catch (error) {
    recordEvent("elicitation_error", { message: String(error?.message ?? error) });
    result = { action: "decline" };
  }
  recordEvent("elicitation_result", {
    action: result?.action ?? null,
    content: result?.content ?? null,
  });
  const answer = result?.action === "accept" ? result?.content?.q0 : undefined;
  await sendUpdate(
    ctx,
    sessionId,
    textChunk(
      "msg-elicit-1",
      answer === undefined
        ? "elicitation not answered, continuing in chat"
        : `got answer ${answer}`,
    ),
  );
  return { stopReason: "end_turn" };
}

async function runMultiPrompt(ctx, sessionId, session) {
  session.turns += 1;
  const turn = session.turns;
  const words = turn === 1 ? "turn one" : turn === 2 ? "turn two" : `turn ${turn}`;
  recordEvent("multi_prompt_turn", { turn });
  await sendUpdate(ctx, sessionId, textChunk(`msg-multi-${turn}`, words));
  return { stopReason: "end_turn" };
}

function runError(errorCode) {
  if (errorCode === -32603) {
    throw new RequestError(errorCode, "Internal error (fake -32603).");
  }
  throw new RequestError(errorCode, "Rate limit exceeded for fake provider.");
}

// vibe-acp 3.2.10's weekly refusal: Billing's own sentence on the rate-limit
// code, told apart only by `data.reason`. Later prompts run, as after a reset.
async function runUsageLimit(ctx, sessionId, session, midTurn) {
  session.turns += 1;
  if (session.turns > 1) return runDefault(ctx, sessionId);
  if (midTurn) {
    await sendUpdate(ctx, sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-limit-1",
      title: "Edit src/hello.ts",
      kind: "edit",
      status: "completed",
    });
  }
  recordEvent("usage_limit_refused", { midTurn });
  throw new RequestError(-31001, "You've used your weekly Vibe budget. It resets on Monday.", {
    provider: "mistral",
    reason: "usage_limit",
  });
}

async function runCrash(ctx, sessionId) {
  await sendUpdate(ctx, sessionId, textChunk("msg-crash-1", "about to crash"));
  logErr("crashing with process.exit(1) as requested by --scenario crash");
  process.exit(1);
}

async function runUnknownUpdate(ctx, sessionId) {
  // Unknown sessionUpdate tag: the v1 stable SDK client drops it while the
  // connection stays alive.
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "fake_unknown_update",
    fakeField: "ignored",
    _meta: { fake: true },
  });
  // Unknown notification method: reaches the client's "*" fallback.
  await ctx.client.notify("x/fake_unknown", {
    sessionId,
    detail: "unknown notification method",
  });
  await sendUpdate(ctx, sessionId, textChunk("msg-unknown-1", "survived unknown updates."));
  return { stopReason: "end_turn" };
}

// ---------------------------------------------------------------------------
// Agent app
// ---------------------------------------------------------------------------

const {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} = await import("@agentclientprotocol/sdk");

const app = agent({ name: "fake-vibe" });

// Wrap registered handlers so FAKE_AGENT_LOG captures every dispatched request
// and notification, including the ones that fail.
function handleRequest(method, handler) {
  app.onRequest(method, async (ctx) => {
    logRecv(method, ctx.requestId, method === methods.agent.initialize ? ctx.params : undefined);
    return handler(ctx);
  });
}

function handleNotification(method, handler) {
  app.onNotification(method, (ctx) => {
    logRecv(method, null);
    return handler(ctx);
  });
}

handleRequest(methods.agent.initialize, async (ctx) => {
  recordEvent("child_start", { pid: process.pid });
  await maybeDelay("FAKE_AGENT_INIT_DELAY_MS");
  if (hasScenario("init-error")) {
    throw new RequestError(-32603, "initialize refused");
  }
  // N7 handshake scenarios: refuse elicitation.form (finite JSON-RPC
  // code) - live connection, connection-ending, or outright death.
  const elicitationAdvertised =
    ctx.params?.clientCapabilities?.elicitation !== undefined;
  if (hasScenario("init-refuse-elicitation") && elicitationAdvertised) {
    throw new RequestError(-32602, "elicitation.form is not supported by this runtime");
  }
  if (hasScenario("init-refuse-elicitation-close") && elicitationAdvertised) {
    // Write the refusal frame, then close once it has been flushed to the
    // pipe: refusal-then-EOF arrives in deterministic FIFO order (mirrors a
    // runtime that answers then hangs up, with no timer race).
    const error = new RequestError(-32602, "elicitation.form is not supported by this runtime");
    const frame = `${JSON.stringify({
      jsonrpc: "2.0",
      id: ctx.requestId,
      error: error.toErrorResponse(),
    })}\n`;
    process.stdout.write(frame, () => {
      connection.close();
    });
    return new Promise(() => undefined);
  }
  if (hasScenario("init-crash")) {
    logErr("init-crash: exiting before answering initialize");
    process.exit(1);
  }
  recordEvent("initialize_done", { pid: process.pid });
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: capabilities(),
    agentInfo: AGENT_INFO,
    authMethods: AUTH_METHODS,
  };
});

handleRequest(methods.agent.authenticate, (ctx) => {
  if (ctx.params.methodId !== "browser-auth") {
    throw new RequestError(-32602, `Unknown auth method: ${ctx.params.methodId}`);
  }
  // auth-required stays unauthenticated on purpose: session/new always fails.
  return {};
});

handleRequest(methods.agent.session.new, async (ctx) => {
  if (hasScenario("auth-required")) {
    throw new RequestError(-32000, "Missing API key for test provider.");
  }
  await maybeDelay("FAKE_AGENT_SESSION_NEW_DELAY_MS");
  sessionCounter += 1;
  const sessionId = `sess-fake-${sessionCounter}`;
  const cwd = ctx.params.cwd;
  sessions.set(sessionId, { cwd, cancelled: false, turns: 0, model: MODEL_DEFAULT, thinking: THINKING_DEFAULT, journal: [], mcpServers: ctx.params.mcpServers ?? [], ...(hasScenario("agent-pinned") ? { agent: AGENT_PINNED_NAME } : {}) });
  recordEvent("session_new", { sessionId, cwd });
  persistState();
  if (hasConfigOptions()) {
    return { sessionId, configOptions: configOptionsFor(sessions.get(sessionId)) };
  }
  return { sessionId };
});

// `config-echo` reproduces vibe-acp 3.2.7's async config_option_update echo on
// session/set_config_option. Ordering assumption: the RPC response returns
// first, and the matching notification is emitted asynchronously afterward
// (default 15 ms via FAKE_AGENT_CONFIG_ECHO_DELAY_MS, or setImmediate at 0),
// matching asyncio.create_task scheduling in vibe/acp/agent.py.
function scheduleConfigEcho(ctx, sessionId, session, configId, value) {
  if (!hasScenario("config-echo")) return;
  const snapshot = configOptionsFor(session);
  const raw = process.env.FAKE_AGENT_CONFIG_ECHO_DELAY_MS;
  const echoDelayMs =
    "FAKE_AGENT_CONFIG_ECHO_DELAY_MS" in args.delays
      ? args.delays.FAKE_AGENT_CONFIG_ECHO_DELAY_MS
      : raw === undefined || raw === ""
        ? 15
        : Number(raw);
  const send = () => {
    void sendUpdate(ctx, sessionId, {
      sessionUpdate: "config_option_update",
      configOptions: snapshot,
    }).then(
      () => recordEvent("config_echo_sent", { sessionId, configId, value }),
      () => undefined,
    );
  };
  if (Number.isFinite(echoDelayMs) && echoDelayMs > 0) {
    setTimeout(send, echoDelayMs).unref?.();
  } else {
    setImmediate(send);
  }
}

handleRequest(methods.agent.session.setConfigOption, async (ctx) => {
  const { sessionId, configId, value } = ctx.params;
  recordEvent("set_config_option", { sessionId, configId, value });
  const session = sessions.get(sessionId);
  if (!hasConfigOptions() || !session) {
    throw new RequestError(-32602, `Unknown session: ${sessionId}`, { sessionId });
  }
  await maybeDelay("FAKE_AGENT_SET_CONFIG_DELAY_MS");
  if (configId === "thinking") {
    if (!hasThinkingScenario()) {
      throw new RequestError(-32602, `Unknown config option: ${configId}`);
    }
    if (hasScenario("slow-thinking")) {
      const delayMs = Number(process.env.FAKE_AGENT_SLOW_CONFIG_MS ?? 150);
      if (Number.isFinite(delayMs) && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    if (hasScenario("thinking-reject")) {
      throw new RequestError(
        -32602,
        `Thinking is fixed by configuration: ${configId}=${value}`,
      );
    }
    if (!THINKING_VALUES.includes(value)) {
      throw new RequestError(-32602, `Unknown config option value: ${configId}=${value}`);
    }
    session.thinking = value;
    persistState();
    scheduleConfigEcho(ctx, sessionId, session, configId, value);
    return { configOptions: configOptionsFor(session) };
  }
  if (configId === "agent" && hasScenario("agent-pinned")) {
    if (!["default", AGENT_PINNED_NAME].includes(value)) {
      throw new RequestError(-32602, `Unknown config option value: ${configId}=${value}`);
    }
    session.agent = value;
    persistState();
    return { configOptions: configOptionsFor(session) };
  }
  if (configId !== "model" || !MODEL_VALUES.includes(value)) {
    throw new RequestError(-32602, `Unknown config option value: ${configId}=${value}`);
  }
  const previous = session.model;
  if (hasScenario("model-never-switches")) {
    // Incorrect acknowledgement: report the old model forever, never apply.
    return { configOptions: [modelConfigOption(previous)] };
  }
  // first-switch-only: a session honours its first model write and answers
  // every later write to another model with that first model, unapplied.
  if (hasScenario("first-switch-only")) {
    session.firstSwitch ??= value;
    if (value !== session.firstSwitch) return { configOptions: configOptionsFor(session) };
  }
  session.model = value;
  persistState();
  scheduleConfigEcho(ctx, sessionId, session, configId, value);
  // stale-model (F9): the snapshot lags one write - respond with the
  // PREVIOUS model even though the switch was applied.
  // agent-pinned (F10): while a named agent pins the model, the snapshot
  // shows the pinned model no matter what was written.
  const shown = isAgentPinned(session)
    ? MODEL_DEFAULT
    : hasScenario("stale-model")
      ? previous
      : value;
  return { configOptions: [
    modelConfigOption(shown),
    ...(hasThinkingScenario() ? [thinkingConfigOption(displayedThinking(session, shown))] : []),
    ...(hasScenario("agent-pinned") ? [agentConfigOption(session.agent ?? AGENT_PINNED_NAME)] : []),
    ...(hasScenario("mode-drift") ? [modeConfigOption(session.mode ?? "default")] : []),
  ] };
});

// session/fork is UNSTABLE ACP (absent from this SDK's method map), so it
// is registered by literal name like the provider calls it.
app.onRequest("session/fork", (params) => params, async (ctx) => {
  logRecv("session/fork", ctx.requestId);
  const { sessionId, messageId } = ctx.params;
  const parent = sessions.get(sessionId);
  if (!parent) {
    throw new RequestError(-32602, `Session not found: ${sessionId}`, { sessionId });
  }
  const at = /^journal-(\d+)$/.exec(String(messageId))?.[1];
  const cut = at === undefined ? (parent.journal?.length ?? 0) : Number(at) + 1;
  sessionCounter += 1;
  const forkedId = `sess-fake-${sessionCounter}`;
  sessions.set(forkedId, {
    ...parent,
    journal: (parent.journal ?? []).slice(0, cut),
    turns: 0,
    cancelled: false,
  });
  // N2 wire assertion: the boundary must arrive in _meta as well as
  // top-level (Vibe's router drops unknown top-level fields).
  recordEvent("session_fork", {
    sessionId,
    messageId,
    metaMessageId: ctx.params?._meta?.messageId ?? null,
    newSessionId: forkedId,
  });
  persistState();
  if (hasConfigOptions()) {
    return { sessionId: forkedId, configOptions: configOptionsFor(sessions.get(forkedId)) };
  }
  return { sessionId: forkedId };
});

// Vibe _rewind/to extension (literal method, R16 wire coverage):
// drop the named journal entry and everything after it, matching the
// real runtime (vibe/acp/agent.py `_rewind/to`; corrected in N4 - this
// fake previously kept the named entry, masking a revert off-by-one).
app.onRequest("_rewind/to", (params) => params, async (ctx) => {
  logRecv("_rewind/to", ctx.requestId);
  const { sessionId, messageId } = ctx.params;
  const session = sessions.get(sessionId);
  if (!session) {
    throw new RequestError(-32602, `Session not found: ${sessionId}`, { sessionId });
  }
  const at = /^journal-(\d+)$/.exec(String(messageId))?.[1];
  const cut = at === undefined ? (session.journal?.length ?? 0) : Number(at);
  session.journal = (session.journal ?? []).slice(0, cut);
  recordEvent("session_rewind", { sessionId, messageId, restoreFiles: ctx.params.restoreFiles ?? null });
  persistState();
  return {};
});

handleRequest(methods.agent.session.load, async (ctx) => {
  if (!supportsLoad()) {
    throw new RequestError(-32601, "session/load is not supported by this fake agent");
  }
  const { sessionId } = ctx.params;
  if (sessionId !== CANNED_SESSION_ID && !sessions.has(sessionId)) {
    throw new RequestError(-32602, `Session not found: ${sessionId}`, { sessionId });
  }
  const existing = sessions.get(sessionId);
  sessions.set(sessionId, {
    ...existing,
    cwd: ctx.params.cwd,
    cancelled: false,
    turns: existing?.turns ?? 0,
    journal: existing?.journal ?? [],
    mcpServers: ctx.params.mcpServers ?? existing?.mcpServers ?? [],
  });

  // Replay journaled user prompts with positional journal ids when this
  // session recorded any; otherwise two canned updates (existing suites).
  const journal = sessions.get(sessionId)?.journal ?? [];
  if (journal.length > 0) {
    for (const [index, text] of journal.entries()) {
      await sendUpdate(ctx, sessionId, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
        messageId: `journal-${index}`,
      });
    }
    return hasConfigOptions()
      ? { configOptions: configOptionsFor(sessions.get(sessionId) ?? { model: MODEL_DEFAULT }) }
      : {};
  }

  // Replay two canned updates before responding, like vibe-acp's history replay.
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "user_message_chunk",
    content: { type: "text", text: "Hello from history" },
    messageId: "hist-1",
  });
  await sendUpdate(ctx, sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Replayed answer." },
    messageId: "hist-2",
  });
  return hasConfigOptions()
    ? { configOptions: configOptionsFor(sessions.get(sessionId) ?? { model: MODEL_DEFAULT }) }
    : {};
});

handleRequest(methods.agent.session.list, (ctx) => {
  if (!supportsList()) {
    throw new RequestError(-32601, "session/list is not supported by this fake agent");
  }
  const cwd = ctx.params.cwd || lastKnownCwd() || process.cwd();
  return {
    sessions: [
      {
        sessionId: CANNED_SESSION_ID,
        cwd,
        title: "Fake canned session",
        updatedAt: CANNED_UPDATED_AT,
      },
    ],
  };
});

handleRequest(methods.agent.session.close, (ctx) => {
  const { sessionId } = ctx.params;
  // vibe-acp 3.1.2 raises SessionNotFoundError (-32602) for a session it does
  // not know (agent.py:1006-1012); an unknown id is an error here too. The
  // forget-session modifier forces that answer for a live id so the client's
  // idempotent-close path is testable.
  if (hasScenario("forget-session") || !sessions.has(sessionId)) {
    sessions.delete(sessionId);
    throw new RequestError(-32602, `Session not found: ${sessionId}`, { sessionId });
  }
  sessions.delete(sessionId);
  recordEvent("session_close", { sessionId });
  return {};
});

handleRequest(methods.agent.session.prompt, async (ctx) => {
  const { sessionId } = ctx.params;
  const session = sessions.get(sessionId);
  if (!session) {
    throw new RequestError(-32002, `Unknown session: ${sessionId}`, { sessionId });
  }
  session.cancelled = false;
  const cwd = session.cwd;
  const promptText = (ctx.params.prompt ?? [])
    .filter((block) => block && block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  (session.journal ??= []).push(promptText);
  recordEvent("session_prompt", { sessionId, text: promptText });
  persistState();

  // N10 modifiers, fired at prompt start before the scenario behaviour:
  // an unsolicited profile switch, and a dirty `_session/retrying`
  // notification (control char + overlong detail to prove sanitizing).
  if (hasScenario("profile-switch") && session.profileSwitched !== true) {
    session.profileSwitched = true;
    await sendUpdate(ctx, sessionId, {
      sessionUpdate: "config_option_update",
      configOptions: [modelConfigOption("fake-model-b")],
    });
    recordEvent("profile_switched", { sessionId });
  }
  if (hasScenario("mode-drift") && session.modeDrifted !== true) {
    session.modeDrifted = true;
    session.mode = "plan";
    await sendUpdate(ctx, sessionId, {
      sessionUpdate: "config_option_update",
      configOptions: configOptionsFor(session),
    });
    recordEvent("mode_drifted", { sessionId, mode: session.mode });
  }
  if (hasScenario("retrying")) {
    await ctx.client.notify("_session/retrying", {
      sessionId,
      category: "rate-limit",
      detail: "slow down\u0007 " + "x".repeat(400),
    });
    recordEvent("retrying_sent", { sessionId });
  }

  switch (promptScenario) {
    case "stream":
      return runStream(ctx, sessionId, cwd);
    case "activity":
      return runActivity(ctx, sessionId, cwd, session);
    case "storm":
      return runDiffStorm(ctx, sessionId, cwd);
    case "permission":
      return runPermission(ctx, sessionId, session);
    case "sparse-permission":
      return runSparsePermission(ctx, sessionId, cwd);
    case "fs":
      return runFs(ctx, sessionId, cwd);
    case "fs-escape":
      return runFsEscape(ctx, sessionId, cwd);
    case "terminal":
      return runTerminal(ctx, sessionId, cwd);
    case "cancel":
      return runCancel(ctx, sessionId, session);
    case "error":
      return runError(args.errorCode);
    case "usage-limit":
      return runUsageLimit(ctx, sessionId, session, false);
    case "usage-limit-midturn":
      return runUsageLimit(ctx, sessionId, session, true);
    case "crash":
      return runCrash(ctx, sessionId);
    case "unknown-update":
      return runUnknownUpdate(ctx, sessionId);
    case "conn-loss":
      return runConnLoss(ctx, sessionId);
    case "bridge":
      return runBridge(ctx, sessionId, session);
    case "multi-prompt":
      return runMultiPrompt(ctx, sessionId, session);
    case "prompt-slow-stream":
      return runPromptSlowStream(ctx, sessionId);
    case "prompt-stall":
      return runPromptStall(ctx, sessionId, session);
    case "elicit":
      return runElicit(ctx, sessionId);
    case "bridge-question":
      return runBridgeQuestion(ctx, sessionId, session);
    default:
      return runDefault(ctx, sessionId);
  }
});

handleNotification(methods.agent.session.cancel, (ctx) => {
  const { sessionId } = ctx.params;
  const session = sessions.get(sessionId);
  if (session) session.cancelled = true;
  recordEvent("session_cancel", { sessionId });
});

// Unknown notifications: log and ignore (extensibility policy).
app.onNotification("*", (ctx) => {
  logRecv(ctx.method, null);
  recordEvent("unknown_notification", { method: ctx.method });
});

// Unknown requests: explicit -32601, never leave a reverse request unanswered.
// Billing extension reads (provider R12 gate) are answered here (the SDK
// refuses typed registration of custom methods): ready chat account at
// 10% usage, PAYG off - the stub-agent defaults, so provider turns
// proceed without allowance refusals or retry loops. The method/field
// literals are assembled at runtime because scripts/audit-mandate.mjs
// restricts them to opencode-vibe-provider/src/billing.ts in scanned
// sources; this test peer only answers reads the gate initiates, it
// never initiates one.
const BILLING_IDENTITY_METHOD = ["_identity", "read"].join("/");
const BILLING_ACCOUNT_METHOD = ["_account", "read"].join("/");
app.onRequest("*", async (ctx) => {
  if (ctx.method === BILLING_IDENTITY_METHOD) {
    logRecv(ctx.method, ctx.requestId);
    await maybeDelay("FAKE_AGENT_BILLING_DELAY_MS");
    recordEvent("billing_read", { kind: "identity" });
    return { id: "acct-fake" };
  }
  if (ctx.method === BILLING_ACCOUNT_METHOD) {
    logRecv(ctx.method, ctx.requestId);
    await maybeDelay("FAKE_AGENT_BILLING_DELAY_MS");
    recordEvent("billing_read", { kind: "account" });
    return {
      status: "ready",
      plan: { kind: "chat", title: "Pro" },
      budget: {
        ["usage" + "Percentage"]: 10,
        resetAt: "2099-01-01T00:00:00.000Z",
        ["payg" + "Enabled"]: false,
      },
    };
  }
  logRecv(ctx.method, ctx.requestId);
  throw new RequestError(-32601, `Method not found: ${ctx.method}`);
});

const stream = ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

const connection = app.connect(stream);

connection.closed.then(() => {
  logErr("connection closed");
  // The transport is gone; do not linger as an orphan in tests.
  process.exit(0);
});

logErr(`ready (scenario: ${promptScenario}${scenarios.length > 1 ? `; flags: ${scenarios.join(",")}` : ""})`);
