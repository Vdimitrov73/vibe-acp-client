# Architecture - vibe-acp-client

Final version (T20), matching the implemented tree. Initial draft: T05.
Sources consolidated: `docs/research/vibe-harness.md` (T01),
`docs/research/acp-protocol.md` (T02),
cross-source gotchas (T03; archived at tag
`archive/process-docs-pre-v0.2.0`),
`docs/research/tui-stack.md` (T04), plus the source files cited below.

> **Removal note (2026-12-12):** the standalone Ink TUI (former component 9,
> `src/tui/`, `src/cli/app-root.tsx`, `src/app.ts`), the `opencode-plugin/`
> delegate package (`delegate_to_mistral_vibe` tool + Vibe Live Activity
> panel), and the facade activity layer (`src/vibe/activity.ts`,
> `onActivity`) were removed. What remains: the shared ACP core and facade
> (`src/vibe/index.ts`), the headless diagnostic CLI (`--check`), and the
> `opencode-vibe-provider` plugin. Historical material is archived at tag
> `archive/process-docs-pre-v0.2.0` (file `removed-tui-and-delegate.md`) and in
> `docs/qa/`; current provider details live in `docs/vibe-provider.md`.

## 1. What this program is

A TypeScript ACP v1 client stack for the official Mistral Vibe harness,
`vibe-acp`, spawned as a subprocess over stdio: a headless diagnostic CLI
plus the shared facade the OpenCode provider plugin consumes. It is a
client and nothing else:

- no agent loop, no tool implementations, no model routing;
- no direct calls to any Mistral API host, enforced at build time (section 10.4);
- no reading, copying, logging or duplicating Vibe credentials (keyring,
  `.env`, env secrets, anything in `~/.vibe` except the provider's documented
  metadata reads, section 9.3);
- no terminal multiplexing tricks: `vibe-acp` owns the protocol session.

The ACP layer (process, acp, session, state, permissions) is UI-independent and
testable headless; the state reducer produces an immutable view model for
consumers. The same ACP layer is exposed as `src/vibe/index.ts` for any ACP
consumer (the OpenCode provider plugin in `opencode-vibe-provider/` and other
host plugins such as a Hermes agent plugin; section 2.1). The facade is
consumer-neutral: its default ACP `clientInfo` reports the real package version
from `package.json`, core error messages carry no OpenCode-specific wording,
and the `vibe-acp-client/vibe` export surface is typed and self-contained with
no `src/cli/` imports.

Mistral documents ACP integration of this harness with third-party IDE clients
(https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides). This client uses
only that documented interface.

## 2. Component map (10 components)

| # | Component | Real location | Owns |
|---|---|---|---|
| 1 | CLI entry / args / composition | `src/cli/` (`main.ts`, `args.ts`, `check.ts`, `refresh.ts`) | argv parsing, diagnostic mode selection (`--check`), provider catalogue refresh (`--refresh-catalog`), absolute project dir, exit codes |
| 2 | vibe-acp process manager | `src/process/` | discovery, spawn with arg arrays, stdio pipes, stderr capture, shutdown ladder, orphan guards |
| 3 | ACP client | `src/acp/client.ts`, `src/acp/registry.ts` | SDK `client()` app, `ndJsonStream`, initialize handshake, capability ledger, typed requests/notifications, reverse-request registry |
| 4 | Session manager | `src/session/` (`manager.ts`, `types.ts`) | `session/new`, `prompt`, `cancel`, capability-gated `load`/`list`/`close`/`fork`, replay routing |
| 5 | Filesystem methods | `src/acp/fs.ts`, `src/acp/path-guard.ts` | `fs/read_text_file`, `fs/write_text_file`, root jail, symlink-safe resolution, size caps |
| 6 | Terminal methods | `src/acp/terminal.ts` | `terminal/create|output|wait_for_exit|kill|release`, byte-capped output, process-group kill |
| 7 | Permission manager | `src/permissions/` | pending queue, ask-first policy, dynamic option ids, timeout deny, cancel-all |
| 8 | Event / state manager | `src/state/`, `src/core/state.ts` | pure `SessionUpdate` reducer, unknown-variant audit, subscription for consumers |
| 10 | Config manager | `src/config/`, `src/core/config.ts` | platform config dir outside `~/.vibe`, strict schema, load/save |
| 11 | Logging / diagnostics | `src/logging/` | file-only sink, levels, redaction, rotation |

### 2.1 Shared facade and two consumers (added 2026-11-24)

The ACP core is consumed through one headless facade, `src/vibe/index.ts`
(`createVibeAgent`, `VibeAgent`, `installReapOnlyGuard`), exported as
`vibe-acp-client/vibe` (`dist/vibe/index.js`). Consumers share it:

| Consumer | Entry point | Uses the facade for |
|---|---|---|
| A. Standalone diagnostic CLI | `src/cli/main.ts` (`--check`) | process discovery/spawn and the `initialize` handshake only |
| C. OpenCode provider plugin | `opencode-vibe-provider/src/index.ts`, provider `vibe-agent` | throwaway discovery session (model/thinking choices, fingerprint-keyed stale-while-revalidate 6 h catalogue cache with atomic deduplicated background refresh, `_meta.thinking_levels`, models.dev output limits), then persistent subprocess plus ACP session per OpenCode session with incremental delivery, `/compact` mirroring of host checkpoints, title hook, idle retirement + `session/load` resume, reasoning/tool/plan streaming, occupancy usage + spend tracking, generation routing across plugin reloads, a permission bridge, `vibe-agent.json` settings with file-only security keys, durable session rows with inflight/replay recovery, allowance gate, elicitation forms, an off-by-default host-tools MCP bridge with parks/wakes/steer (when its `subagent` tool is allowlisted, Vibe's internal subagents are disabled in every spawned child so delegation stays host-visible), native fork/rewind lineage with foreign catch-up, a prestart spare, diagnostics RPC/log, and a bounded per-turn reuse/rebuild trace exposed through RPC and the optional `VIBE_ACP_DEBUG` JSONL file; see `docs/vibe-provider.md` |
| D. Other ACP consumers (e.g. Hermes host plugin) | `vibe-acp-client/vibe` | the same facade directly; default `clientInfo.version` comes from `package.json` and core errors are provider-neutral |

The former `opencode-plugin/` delegate package was removed on 2026-12-12;
its historical design record is archived at tag
`archive/process-docs-pre-v0.2.0` (file `removed-tui-and-delegate.md`), with QA
evidence under `docs/qa/`.
`opencode-vibe-provider/` is a second separate public package
(`opencode-vibe-provider`, provider id `vibe-agent`) with the same shape,
consuming the facade for model discovery and per-call language-model
execution; operator documentation: `docs/vibe-provider.md`.

Import direction: the facade imports `core`, `logging`, `config`, `process`,
`acp`, `session`, `state` and `permissions`, and nothing from `src/cli/`.
ESLint carries mandate rules only (no import-direction rules), so
`tests/unit/vibe-imports.test.ts` (BFS over static and dynamic imports) is the
sole automated enforcement, and it covers `src/cli/`.

Exit guards are split by consumer: `installExitGuards` (signal handlers,
shutdown ladder, `process.exitCode`) remains available for standalone
harnesses such as `tests/live/`; the diagnostic CLI installs none. The
plugin must not touch host signal handling or the host exit code, so it
registers only `installReapOnlyGuard` (`src/process/manager.ts:245-276`): one
`process.on("exit")` listener that SIGKILLs live child trees, removed when the
plugin unloads. No plugin code registers a signal handler or writes
`process.exitCode`.

### 2.2 Removed live activity and delegate plugin (archived)

The removed `opencode-plugin/` delegate package, its TUI/activity pipeline and
their historical design notes are archived at tag
`archive/process-docs-pre-v0.2.0` (file `removed-tui-and-delegate.md`).
Nothing in that archive describes current shipped code.

## 3. Architecture diagram

```
+--------------------------------------------------------------------------------------+
| (1) CLI ENTRY / ARGS / COMPOSITION          src/cli/**   package.json bin:            |
| argv: [projectDir] [--check] [--vibe-acp <path>] [-- <agent args>] [-h|--help]         |
|       [-V|--version]                                                                  |
| resolve projectDir to an absolute realpath; mode = check; exit 0/1/2              |
| bin launcher (bin/vibe-acp-client.js) selects 3 when dist/ is missing             |
+----------------+--------------------------------+-----------------------------------+
                 |                                |
                 | config load / overrides        | open file log early (before spawn)
                 v                                v
  +-------------------------------+   +------------------------------------------------+
  | (10) CONFIG MANAGER           |   | (11) LOGGING / DIAGNOSTICS                     |
  | src/config, src/core/config   |   | src/logging                                    |
  | platform config dir only:     |   | file-only sink (<configDir>/logs/app.log):     |
  |  linux  $XDG_CONFIG_HOME/...  |   | levels, 1 MiB rotation, redaction before       |
  |  macos  ~/Library/Application |   | serialization; stderr tap from (2); never fd1  |
  |         Support/...           |   +-----------------------+------------------------+
  |  win32  %APPDATA%/...         |                           ^
  | strict zod schema: exePath,   |                           | log records
  | extraArgs, logLevel,          |                           | from every module
  | permissionPolicy, timeouts,   |                           |
  | optional projectDir           |                           |
  | never opens ~/.vibe/keyring   |                           |
  +---------------+---------------+                           |
                  | exePath, args, permission policy          |
                  v                                           |
  +-------------------------------+                           |
  | (2) PROCESS MANAGER           |                           |
  | src/process                   |                           |
  | discover(): config -> PATH    |                           |
  |   -> known locations          |                           |
  | spawn(exe, argv[]) shell:false|                           |
  | stdout reserved for protocol  |                           |
  | stderr -> 64 KiB tail + log   |                           |
  | shutdown ladder + tree kill   |---------------------------+
  +---------------+---------------+                |
                  |                               |
     stdin: NDJSON (client -> agent)  ^           | stderr
     stdout: NDJSON (agent -> client) |           v
                  v                               |
+-----------------------------------------------------------------------------------+
|  vibe-acp SUBPROCESS  (official Mistral Vibe harness, unmodified, no args required) |
|  stdin  <- JSON-RPC 2.0 requests + notifications, newline-delimited UTF-8          |
|  stdout -> JSON-RPC only. Never human text, never logs.                            |
|  stderr -> diagnostics; captured by (2), written by (11), never parsed as protocol |
+-----------------------------------------+------------------------------------------+
                                          | bytes (NDJSON, multi-MB lines possible)
                                          v
+----------------------------------------------------------+  +---------------------+
| (3) ACP CLIENT                                  src/acp   |  | (5) FS METHODS      |
|                                                          |  | src/acp/fs          |
|  acp.client({ name })                                    |  |                     |
|    .onRequest / .onNotification                          |  | fs/read_text_file   |
|    .connect(acp.ndJsonStream(                            |<-+ fs/write_text_file  |
|        Writable.toWeb(child.stdin),                      |  |                     |
|        Readable.toWeb(child.stdout)))                    |  | root-set check +    |
|                                                          |  | realpath containment|
|  - initialize: protocolVersion 1, clientCapabilities      |  | -32602 on escape,   |
|    fs + terminal only, clientInfo                        |  | missing file or     |
|  - capability ledger (agent caps -> feature gate)        |  | size overflow       |
|  - typed request() / notify() to the agent               |  |                     |
|  - reverse router:                                       |  +----------+----------+
|      fs/*            -> (5)                               |             ^
|      terminal/*      -> (6)                               |             |
|      request_permission -> (7)                            |             |
|      elicitation/create -> caller's handler, else -32602  |             |
|      anything else    -> -32601 (never silence)           |             |
+----+--------------------------------+--------------------+             |
     |                                |                                  |
     | session/update notifications    | handles return to (3) via SDK    |
     | (all 19 v1 variants handled;    | handler promise                  |
     | unknown tag -> audit list)      v                                  |
     v                                v                                  |
+------------------------------+   +-----------------------------+        |
| (4) SESSION MANAGER          |   | (6) TERMINAL METHODS        |        |
| src/session                  |   | src/acp/terminal            |<-------+
|                              |   |                             |
| newSession(cwd absolute)     |   | terminal/create (no PTY,    |
| prompt(text)                 |   |   argv array, cwd jailed)   |
| cancel()                     |   | terminal/output (256 KiB    |
| load/list/close/fork ONLY if |   |   buffer, outputByteLimit)  |
| the agent advertised them    |   | terminal/wait_for_exit      |
| routes updates to (8)        |   | terminal/kill (group)       |
|                              |   | terminal/release (kill +    |
|                              |   |   invalidate, idempotent)   |
+--------------+---------------+   +-----------------------------+
               |
               | session updates / prompt result / lifecycle
               v
+------------------------------+   +-----------------------------+
| (8) EVENT / STATE MANAGER    |   | (7) PERMISSION MANAGER      |
| src/state, src/core/state    |   | src/permissions             |
|                              |   |                             |
| reduceSessionUpdate(state,   |   | FIFO pending queue          |
|   update) -> ViewState pure  |   | default: ask                |
| never throws; unknown tag -> |   | dangerous/session-wide never |
| unknownUpdates audit list    |   | auto-approved               |
| no import of src/cli         |   | option ids read from agent  |
| caps: text 100k, output 8k,  |   | 5 min timeout -> deny       |
| 500 finalized messages       |   | cancelAllPending() on cancel|
+--------------+---------------+   +--------------+--------------+
               |                                  ^
               | snapshot + subscribe             | answer(id, optionId | cancelled)
               v                                  |
```

Read the diagram as three columns: the left spine is lifecycle and
configuration, the middle column is the wire (process, ACP, session, state), the
right column is agent-initiated work (fs, terminal, permission) plus the
permission bridge. The state manager (8) remains available to facade consumers
and tests; the removed TUI is archived. Handlers (5)(6)(7) return their results
up to (3) through the SDK handler promise; there is no second channel.

## 4. Data flow

### 4.1 Interactive startup (removed and archived)

The former interactive TUI composition root was removed on 2026-12-12; its
historical description is at tag `archive/process-docs-pre-v0.2.0` (file
`removed-tui-and-delegate.md`).
The diagnostic path in 4.2 and the provider facade in 4.3 are the current
startup flows.

### 4.2 Startup (`--check`, non-billable)

Same discovery and handshake steps, then print the negotiated protocol version,
agent info, agent capabilities, advertised client capabilities, supported
features and auth methods, then run the shutdown ladder
(`src/cli/check.ts:78-205`). `--check` never calls `session/new`, never sends
`session/prompt`, never authenticates, and is bounded by the configured
`startupTimeoutMs` (default 45 s). Integration tests assert the zero-prompt property
from the fake agent's request log.

### 4.3 Prompt turn

1. (9) submits text -> (4) `prompt(text)`.
2. (3) delivers `session/update` notifications in arrival order.
3. (4) routes each update to (8) and filters by active session.
4. (8) produces a new immutable `ViewState`: append text deltas, upsert tool
   calls by `toolCallId`, replace plan blocks, replace the ephemeral usage
   status (`usage:current`) instead of appending one line per report, and
   record session info.
5. (9) re-renders the live tail; finalized messages move into `<Static>` once.
6. The turn ends when the prompt response resolves with `stopReason`; (8)
   finalizes the tail, records the prompt-response `usage` when present, and
   records a system row for non-`end_turn` stops.

### 4.4 Reverse request (agent -> client)

1. Agent sends `fs/read_text_file`, `terminal/create`,
   `session/request_permission`, `elicitation/create`, or an unknown method.
2. (3) dispatches to the registered handler: (5), (6), (7), the
   elicitation handler, or the `"*"` fallback which returns `-32601`.
3. (5)/(6) validate the path/command against the project root set at the time
   of use and perform the I/O; failures throw `RequestError` (`-32602` for a
   rejected path, `-32002` for an unknown terminal).
4. (7) enqueues a permission, publishes it, and awaits the user. On
   `session/cancel` or shutdown it answers every pending request as `cancelled`
   (a deny on the vibe side).
5. No reverse request is left unanswered: a result or an explicit error is
   always returned, otherwise the agent would deadlock.

### 4.5 Cancel

(9) `onCancelTurn` -> (4) sends the `session/cancel` notification and waits up
to 5 s for the prompt to settle -> (7) answers all pending permissions with
`cancelled` -> (8) marks unfinished tool calls cancelled -> the prompt resolves
with `stopReason: "cancelled"`.

### 4.6 Teardown

`VibeAgent.dispose()` (`src/vibe/index.ts`) runs once; later calls return the
same promise: permissions `cancelAllPending("shutdown")`, or
`"connection-lost"` when the connection already failed -> session shutdown
(cancel a running turn, gated `session/close`, then client close) -> listeners
removed -> process shutdown ladder -> confirm exit within 2 s or force-kill the
tree -> store marked closed. A failing step is logged and the next one still
runs. A failed startup takes the same path. `--check` has no session, so it
closes the client and runs the same ladder itself (`src/cli/check.ts`), and the
CLI then flushes the log.

## 5. Locked decisions

| Decision | Locked value | Justification |
|---|---|---|
| Runtime | Root CLI/facade and provider Node >= 22.19.0 (one floor); ESM (`"type":"module"`, tsconfig `NodeNext`) | both packages verified on Node 22.24.0; the provider's OpenCode host SDK (`@effect/platform-node`/`undici` 8) declares >=22.19.0, which the root now matches; all runtime dependencies are ESM |
| Distribution | Dual install: npm `opencode-vibe-provider` for users, Git checkout + `npm run setup` for developers; root `vibe-acp-client` and provider `opencode-vibe-provider` are both public; provider depends on the published root package with a caret semver range; npm `bin` -> `dist/cli/main.js` plus `bin/vibe-acp-client.js` launcher (exit 3 when build is missing) | documented in `docs/distribution.md`; single root bin `vibe-acp-client`; provider lock resolves `vibe-acp-client` from registry.npmjs.org |
| ACP SDK | `@agentclientprotocol/sdk@^2.9.1` (lockfiles pin 2.15.0) + root `zod@^4.6.7` (SDK peer allows `^3.25.76 || ^4.0.0`) | `client()` API; connection classes removed in 2.x |
| Transport | `acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))` | no `StdioClientTransport` in 2.x; matches the SDK examples |
| Diffs | `diff@^9` | line diffs for tool-call diff content |
| Tests | `vitest` unit + integration, fake ACP agent in `tests/fake-agent` | fake agent gates development before any real Vibe session |
| Lint | ESLint 9 flat config | carries the import/shell/network mandate rules |
| Subprocess | `node:child_process` `spawn` with arg arrays only, `shell: false` | no shell interpolation, no command-injection surface |
| TypeScript | `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals/Parameters`, `verbatimModuleSyntax` | strictness is a project rule (`tsconfig.json`) |

Runtime dependency allowlist (`scripts/audit-mandate.mjs`):
`@agentclientprotocol/sdk`, `zod`, `diff`. The provider manifest has its own
allowlist: `@opencode/client`, `@opencode/plugin` and the
`vibe-acp-client` facade by caret semver range. Explicitly not allowed in either
manifest: `@mistralai/*`, LLM/HTTP SDKs, keytar/keyring/libsecret, native
addons.

## 6. File layout (actual)

```
vibe-acp-client/
  package.json                 name vibe-acp-client, version, bin, engines.node >= 22.19.0, type: module
  package-lock.json            committed exact pins
  tsconfig.json                strict, NodeNext, noUncheckedIndexedAccess, noEmit
  tsconfig.build.json          emits src/ -> dist/
  eslint.config.mjs            flat config + mandate rules
  vitest.config.ts             30 s timeouts, passWithNoTests
  bin/
    vibe-acp-client.js         optional launcher -> dist/cli/main.js (exit 3 if missing)
  scripts/
    audit-mandate.mjs          source scan + manifest/allowlist audit
    check-release-versions.mjs five-record version and package-identity gate
    setup-source.mjs           cross-platform root/provider setup for both dependency modes
  src/
    cli/
      main.ts                  entry, mode dispatch, version, exit codes
      args.ts                  argv parser, usage text, env override
      check.ts                 --check handshake diagnostic
      refresh.ts               --refresh-catalog
    core/                      shared types, no I/O
      types.ts                 ids, AgentInfo, StopReason, Usage, Unsubscribe
      state.ts                 view model (section 8)
      errors.ts                AppError hierarchy and JSON-RPC mapping helpers
      capabilities.ts          AgentFeature union, ledger types
      config.ts                strict config schema and defaults
      logging.ts               Logger/Redactor interfaces, LogLevel
      permissions.ts           pending permission and outcome types
      process.ts               ProcessHandle, ShutdownOptions, ProcessManager
      transport.ts             AcpRequestOptions (signal, fixed and idle timeouts)
      version.ts               package version
      index.ts                 barrel
    process/
      discovery.ts             config -> PATH -> known locations
      manager.ts               ProcessManager: resolve, spawnAgent, shutdownAll, signals
      handle.ts                one child: pipes, stderr capture, shutdown ladder
      kill.ts                  process-group kill, taskkill /T /F
      env.ts                   child env allowlist
      stderr.ts                64 KiB ring buffer, line cap
      platform.ts              platform detection
      index.ts                 barrel
    acp/
      client.ts                SDK client, initialize, ledger, reverse router
      registry.ts              reverse-request registry (-32601 default)
      fs.ts                    fs/read_text_file, fs/write_text_file (1/5 MiB caps)
      path-guard.ts            root set, realpath containment, -32602 errors
      terminal.ts              terminal/* lifecycle, 256 KiB buffers
      index.ts                 barrel
    session/
      manager.ts               newSession, prompt, cancel, load/list/close/fork, shutdown
      types.ts                 SessionHandle, PromptResult, AuthError, SessionError
      index.ts                 barrel
    state/
      store.ts                 StateStore: snapshot, applyUpdate, subscribe
      reducer.ts               pure reducers for all 19 update variants
      segments.ts              text/tool-call segment helpers and caps
      unknown.ts               unknown-update and error audit lists
      index.ts                 barrel
    permissions/
      manager.ts               queue, answer, timeout, cancelAllPending
      policy.ts                option classification, dangerous-request detection
      types.ts                 policy and event types
      index.ts                 barrel
    config/
      manager.ts               config.json load/save, atomic write
      schema.ts                client schema (adds optional projectDir; legacy theme/tuiMode dropped)
      paths.ts                 platform directories, ~/.vibe guard
      index.ts                 barrel
    logging/
      logger.ts                FileLogger, rotation, NullLogger
      redact.ts                SecretRedactor
      index.ts                 barrel
    vibe/
      index.ts                 headless facade: createVibeAgent, VibeAgent, installReapOnlyGuard
  tests/
    unit/                      one file per module
    integration/               flows against the fake agent
    fake-agent/                deterministic ACP v1 agent + README
    live/                      manual checks against the real vibe-acp (phases 2-4 billable)
  opencode-vibe-provider/      OpenCode provider plugin, own package and lockfile
  docs/
    architecture.md            this file
    acp-compatibility.md       method/capability matrix
    development.md             setup, scripts, fake-agent workflow
    troubleshooting.md         failure paths and fixes
    vibe-provider.md           provider plugin behavior and limits
    distribution.md            install modes, versioning, publishing
    research/                  T01-T04 reports, vibe-check-output.md
    plan/                      plan and review notes
    qa/                        manual verification records
```

The history of removed components is not in the tree; it is kept at tag
`archive/process-docs-pre-v0.2.0`.

## 7. Module interfaces (implemented surface)

### 7.1 Process manager (component 2)

```ts
export type Platform = "linux" | "darwin" | "win32";

export interface DiscoveryProbe { path: string; exists: boolean; executable: boolean; }
export interface DiscoveryResult {
  found: boolean;
  executablePath: string | null;
  source: "config" | "path" | "known-location";
  probes: readonly DiscoveryProbe[];
  platform: Platform;
}

export interface ProcessHandle {
  readonly pid: number;
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  readonly exited: Promise<ExitInfo>;
  readonly startupTimedOut: boolean;
  readonly running: boolean;
  onExit(listener: (info: ExitInfo) => void): Unsubscribe;
  onStderrLine(listener: (line: string) => void): Unsubscribe;
  stderrTail(maxLines?: number): readonly string[];
  waitForExit(timeoutMs?: number): Promise<ExitInfo>;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface ProcessManager {
  readonly platform: Platform;
  discover(override?: { executablePath?: string }): Promise<DiscoveryResult>;
  resolveExecutablePath(override?: { executablePath?: string }): Promise<string>;
  spawn(options: SpawnOptions): Promise<ProcessHandle>;
  shutdown(handle: ProcessHandle, options?: ShutdownOptions): Promise<ShutdownReport>;
  shutdownAll(reason?: string): Promise<void>;
  killAllSync(): number;
  installSignalHandlers(onSignal: (signal: NodeJS.Signals) => Promise<void>): Unsubscribe;
}
```

Contract notes: `spawn` requires an absolute executable and `cwd`, passes a
literal argv array, and always sets `shell: false`. posix spawns
`detached: true` and signals the group; Windows uses
`taskkill /pid <pid> /T /F`; Windows known-location discovery also checks the
`uv/tools/mistral-vibe/Scripts` directory under `APPDATA` and `LOCALAPPDATA`.
Shutdown is memoized per child and escalates stdin EOF -> group SIGTERM ->
group SIGKILL, then sweeps the tree.

### 7.2 ACP client (component 3)

```ts
export interface CapabilityLedger {
  readonly protocolVersion: 1;
  readonly agentInfo: AgentInfo;
  readonly advertised: ClientCapabilities;
  readonly supported: ReadonlySet<AgentFeature>;
  readonly authMethods: readonly AuthMethod[];
  readonly raw: InitializeResponse;
}

export class AcpClient {
  get status(): AcpClientStatus;
  get ledger(): CapabilityLedger | null;
  get protocolVersion(): 1 | null;
  get terminalHost(): TerminalHost | null;
  get rootSet(): RootSet | null;
  supports(feature: AgentFeature): boolean;
  onUpdate(listener: (event: SessionUpdateEvent) => void): Unsubscribe;
  onUnknownNotification(listener: (event: UnknownNotificationEvent) => void): Unsubscribe;
  onDisconnect(listener: (event: DisconnectEvent) => void): Unsubscribe;
  registerRequestHandler<P, R>(method: string, handler: (params: P) => R | Promise<R>): void;
  start(): Promise<CapabilityLedger>;
  request<Result = unknown>(method: string, params?: unknown, options?: AcpRequestOptions): Promise<Result>;
  notify(method: string, params?: unknown): void;
  close(options: { reason: string; flushMs?: number }): Promise<void>;
}
```

Contract notes: advertised capabilities are exactly `fs` (read+write) and
`terminal: true` when the handlers exist; `elicitation.form` is advertised only
if an elicitation handler is supplied. The provider supplies one when OpenCode's
form service is available; `--check` does not. If the agent refuses `initialize`
because of it, the client retries without it. `plan` is not advertised.
`supports()` reads the ledger, never the agent version. Unknown reverse requests get `-32601`; `elicitation/create` answers `-32602` when no
handler exists. `startupTimeoutMs` bounds the `initialize` handshake (default
45 s); the facade also bounds the whole spawn plus initialize sequence with the
same budget, kills the hung child process tree on expiry and surfaces
`StartupTimeoutError`.

### 7.3 Session manager (component 4)

```ts
export class SessionManager {
  get active(): SessionHandle | null;
  get sessions(): readonly SessionSummary[];
  onCancel(handler: CancelHook): Unsubscribe;
  newSession(projectDir: string): Promise<SessionHandle>;
  setModel(model: string): Promise<ConfigOption>;
  prompt(text: string, options?: PromptOptions): Promise<PromptResult>;
  cancel(expectedSessionId?: SessionId): void;
  list(options?: SessionListOptions): Promise<SessionListPage>;
  load(sessionId: SessionId): Promise<SessionHandle>;
  fork(sessionId: string, messageId: string): Promise<SessionHandle>;
  close(expectedSessionId?: SessionId): Promise<void>;
  shutdown(): Promise<void>;
  getSessionId(): SessionId;
}
```

Contract notes: one prompt at a time (`PromptInFlightError`); `session/prompt`
is not under the fixed request timeout - it fails only after
`promptIdleTimeoutMs` (default 300 s) with no session update for that
session (streaming activity resets the window). On expiry the manager sends
`session/cancel`, runs cancel hooks, closes the store turn and rejects with
`PromptIdleTimeoutError`; a late prompt response is ignored via the pending
prompt's `timedOut` flag. `cwd` is resolved
to an absolute realpath. `list`, `load`, `close` and `fork` check the capability
ledger and throw `CapabilityError` when absent. `session/load` replays history as
`session/update`; both `-32002` and `-32602` are treated as "unknown session"
for close/load. Auth failures (`-32000`) become `AuthError` carrying the
official setup instruction; no credential is read. No local session database.
`setModel(model)` and `setConfigOption(id, value)` select an advertised
option for the active session via `session/set_config_option`: the value is
validated against the choices advertised in `session/new` (retained on the
handle as a bounded `ConfigOption.options` list, groups flattened, 256 choices
max), rejected while a prompt is in flight, and the response must confirm the
new value or the call throws `SessionError` before any prompt is sent. An
agent rejection (`-32602`/`-32002`) of the request itself throws
`ConfigOptionRejectedError` with only the requested config id and value (never
the raw agent text).

### 7.4 State store (component 8)

```ts
export interface StateStore {
  readonly state: ViewState;
  getState(): ViewState;
  applyUpdate(sessionId: string, update: unknown): void;
  applyNotification(method: string, params: unknown): void;
  setConnection(status: ConnectionStatus, detail?: string | null): void;
  setSessionInfo(sessionId: string, cwd: string, title: string | null): void;
  finishTurn(stopReason: StopReason, usage?: Usage | null): void;
  cancel(): void;
  beginTurn(): void;
  reset(): void;
  subscribe(listener: (state: ViewState) => void): Unsubscribe;
}

export function reduceSessionUpdate(
  state: ViewState,
  sessionId: string,
  raw: unknown,
  options: ReduceOptions,
): ViewState;
```

Contract notes: updates are typed `unknown` on purpose; a malformed or
newer-than-SDK payload is recorded in `state.errors` / `state.unknownUpdates`
and never thrown at the caller. The reducer is pure, performs no I/O and imports
nothing from `src/cli`. Usage is an ephemeral status: a `usage_update` (or a
`notice` titled `Context usage`, which vibe sends for the same report) replaces
the single `usage:current` notice segment and sets `state.usage`; `finishTurn`
also records the prompt-response token totals. Every other `notice` stays
append-only because it is a distinct event. Caps: 100,000 chars per text
segment, 8,000 chars per tool output excerpt, 500 finalized messages, 100
unknown updates, 100 state errors.

Turn-closed gate. `cancel()` finalizes the tail as `cancelled` and closes the
turn. Real vibe 3.1.2 keeps flushing trailing `session/update` notifications
after `session/cancel` (text, `usage_update`, `tool_call_update`); applying them
would reopen a streaming tail that nothing finalizes, so the view model would
never return to idle (archived live phase-3 record, `live-phase3.json` step 5,
tag `archive/process-docs-pre-v0.2.0`). While the turn is
closed, `applyUpdate` and `applyNotification` drop `session/update` payloads
without touching state; unknown notification methods are still audited.
`SessionManager.prompt` calls `beginTurn()` before it sends
`session/prompt`, and `setSessionInfo`/`reset` clear the gate so a new or loaded
session receives its replayed updates. `finishTurn` neither opens nor closes the
gate; a cancelled turn is never double-finished because
`SessionManager.completePrompt` skips `finishTurn` when `pending.cancelled` is
set. Added in d18b70b, with regression coverage in `tests/unit/state.test.ts`
and `tests/unit/session.test.ts`.

### 7.5 Filesystem methods (component 5)

```ts
export interface RootSet { readonly roots: readonly string[]; readonly caseSensitive: boolean; }

export function buildRootSet(input: { cwd: string; additionalDirectories?: readonly string[] }): Promise<RootSet>;
export function assertReadable(rootSet: RootSet, requestedPath: string): Promise<string>;
export function assertWritable(rootSet: RootSet, requestedPath: string): Promise<string>;
export function assertDirectoryInside(rootSet: RootSet, requestedPath: string): Promise<string>;

export function createFsMethods(options: {
  rootSet: RootSet;
  maxReadBytes?: number;   // default 1 MiB
  maxWriteBytes?: number;  // default 5 MiB
}): FsMethods;
```

Contract notes: every request is re-validated at call time. Roots are realpath
resolved. A symlink that resolves outside the root is rejected. Missing writes
are allowed only when the parent directory already exists; directories are never
created. Rejections use JSON-RPC `-32602`; reads also cap file size and reject
directories. Hard links are not detectable and are not blocked (see
SECURITY.md).

### 7.6 Terminal methods (component 6)

```ts
export interface TerminalHost {
  create(params: CreateTerminalRequest): Promise<CreateTerminalResponse>;
  output(params: TerminalOutputRequest): Promise<TerminalOutputResponse>;
  waitForExit(params: WaitForTerminalExitRequest): Promise<WaitForTerminalExitResponse>;
  kill(params: KillTerminalRequest): Promise<KillTerminalResponse>;
  release(params: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse>;
  releaseAll(reason: string): Promise<void>;
  readonly count: number;
}
```

Contract notes: no PTY; the command is spawned with an argv array, `shell:
false`, a jailed `cwd`, and an env built from the allowlist plus validated
overrides (sensitive names such as `*KEY*`, `*TOKEN*` are dropped). Each terminal
keeps a 256 KiB buffer honoring `outputByteLimit`; truncation is explicit.
`kill` signals the process group after a 500 ms grace; `release` kills if
running, invalidates the id and is idempotent. `releaseAll` runs on close and
connection loss. Unknown ids answer `-32002`.

### 7.7 Permission manager (component 7)

```ts
export class PermissionManager {
  constructor(options?: { policy?: Partial<PermissionPolicy>; timeoutMs?: number; logger?: Logger });
  get defaultMode(): PermissionDefaultMode;   // "ask" today
  get pendingCount(): number;
  registerAsHandler(host: PermissionHandlerHost): void;
  observeUpdate(sessionId: string, update: unknown): void;
  request(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  list(): readonly PendingPermission[];
  waitForAnswer(requestId: string): Promise<PermissionOutcome>;
  answer(requestId: string, answer: PermissionAnswer): PermissionOutcome;
  cancelAllPending(reason: PermissionCancelReason): number;
  subscribe(listener: PermissionManagerListener): Unsubscribe;
}
```

Contract notes: every request is answered exactly once. With no interactive
listener the manager denies immediately. Dangerous requests (tool kinds
`execute/edit/write/delete/move`, or any session-wide/permanent grant option)
are never auto-approved. Timeout (default 300 s) answers `cancelled`, which
vibe treats as DENY. A reject option also maps to `cancelled`; option ids are
never hardcoded. `observeUpdate` is fed every `session/update` notification
(from the facade's `client.onUpdate` listener) and caches the title, kind,
tool name (`_meta.tool_name` wins over `name`) and raw input of streamed
`tool_call` / `tool_call_update` entries (bounded; nested per session/tool-call
maps, with a per-entry raw-input cap). A permission request that carries only
the tool call id (vibe 3.2.7 main-session shape) consumes the cached entry and
is enriched before its `dangerous` classification and before the consumer sees
it. Cached entries are cleared per session on turn settlement, on
`cancelAllPending` and on session close.

### 7.8 Config manager (component 10)

```ts
export interface ClientConfig {
  exePath: string;             // default "vibe-acp"
  extraArgs: readonly string[];
  permissionPolicy: "ask";     // only value today
  logLevel: "debug" | "info" | "warn" | "error";
  startupTimeoutMs: number;    // default 45_000
  requestTimeoutMs: number;    // default 120_000 (control requests)
  promptIdleTimeoutMs: number; // default 300_000 (session/prompt inactivity window)
  projectDir?: string;         // accepted, not applied
}

export class ConfigManager {
  constructor(options?: ConfigManagerOptions);
  paths(): ConfigPaths;
  getConfig(): ClientConfig;
  get origins(): ConfigOrigins;
  validate(candidate: unknown): ClientConfig;
  load(overrides?: Partial<ClientConfig>): Promise<ClientConfig>;
  save(config: ClientConfig): Promise<void>;
}
```

Contract notes: the schema is strict; unknown keys are a `ConfigError` (exit 2).
`config.json` is written atomically with mode 0600 after validation. Paths are a
pure function of env/platform; `resolveConfigPaths` throws if the result would
be inside `<home>/.vibe`. No `.env` or keyring access exists. Only the CLI
reads this file, and `--check` applies `exePath`, `extraArgs`, `logLevel` and
`startupTimeoutMs`. `permissionPolicy`, `requestTimeoutMs`,
`promptIdleTimeoutMs` and `projectDir` are validated but have no effect there:
`--check` opens no session and sends no prompt, and the positional argument or
cwd chooses the directory. The provider takes its timeouts from
`vibe-agent.json` or its plugin options, never from this file. Legacy `theme`
and `tuiMode` keys are dropped on load, so old files keep working.

### 7.9 Logger (component 11)

```ts
export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
  flush(): Promise<void>;
  readonly destination: string;
}
```

Contract notes: the only sink is `<configDir>/logs/app.log`, mode 0600, rotated
once at 1 MiB to `app.log.1`. Writes are synchronous so crash paths keep their
records. The logger never holds stdout/stderr and cannot write there. Every
record is redacted: `Bearer ...`, `Authorization`, `key=value` secrets, `sk-`
keys, long hex strings, and literal values of sensitive-looking environment
variables (held in memory only for scrubbing).

### 7.10 Removed TUI boundary (archived)

The former Ink/plain TUI interfaces and key bindings were removed with
`src/tui/`; their historical record is at tag
`archive/process-docs-pre-v0.2.0` (file `removed-tui-and-delegate.md`).
The view-model contract in section 8 remains implemented in `src/state/`.

### 7.11 CLI entry (component 1)

```ts
export interface CliOptions {
  readonly projectDir: string;        // absolute realpath
  readonly mode: "interactive" | "check" | "refresh-catalog";
  readonly exePathOverride?: string;
  readonly agentArgs: readonly string[];
  readonly help: boolean;
  readonly version: boolean;
}

export function parseArgv(argv: readonly string[], env?: Record<string, string | undefined>): ParsedArgs;
export function parseArgs(argv: readonly string[], deps?: ParseArgsDeps): Promise<CliOptions>;
export function usageText(version: string): string;
export function main(argv?: readonly string[]): Promise<number>;
```

Flags: `--check`, `--refresh-catalog`, `--vibe-acp <path>` (or
`--vibe-acp=<path>`), `-- <agent args>`, `-h/--help`, `-V/--version`. Unknown
options and extra positionals are usage errors (exit 2). Executable
precedence: flag > `VIBE_ACP_CLIENT_VIBE_ACP` > config > discovery. `main`
returns 0 (ok), 1 (runtime/diagnostic failure), 2 (usage/config).
`--refresh-catalog` removes the provider's `vibe-agent-catalog.json` and exits
0; invoking without `--check` or `--refresh-catalog` is a usage error, and so is
passing both; the former interactive mode was removed. The `bin/` launcher uses 3 when `dist/`
is missing.

## 8. View-model contract (state <-> consumers)

Implemented in `src/core/state.ts`; produced by `src/state/reducer.ts`.

```ts
export type ConnectionStatus =
  | "idle" | "starting" | "initializing" | "ready" | "closing" | "closed" | "failed";

export type SegmentKind =
  | "text" | "reasoning" | "toolcall" | "diff" | "plan" | "error" | "notice" | "unknown";

export interface SegmentBase { readonly id: string; readonly kind: SegmentKind; readonly finalized: boolean; }

export interface TextSegment extends SegmentBase { readonly kind: "text"; readonly text: string; readonly truncated: boolean; }
export interface ReasoningSegment extends SegmentBase { readonly kind: "reasoning"; readonly text: string; }
export interface ToolCallSegment extends SegmentBase {
  readonly kind: "toolcall";
  readonly toolCallId: ToolCallId;
  readonly title: string;
  readonly name: string | null;
  readonly toolKind: ToolKind;
  readonly status: ToolCallStatus;
  readonly locations: readonly ToolCallLocation[];
  readonly rawInput: unknown;
  readonly outputExcerpt: string;
  readonly terminalId: string | null;
}
export interface DiffSegment extends SegmentBase {
  readonly kind: "diff";
  readonly toolCallId: ToolCallId;
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
  readonly added: number;
  readonly removed: number;
}
export interface PlanEntry { readonly content: string; readonly status: "pending" | "in_progress" | "completed"; readonly priority: "low" | "medium" | "high"; }
export interface PlanSegment extends SegmentBase { readonly kind: "plan"; readonly entries: readonly PlanEntry[]; }
export interface ErrorSegment extends SegmentBase { readonly kind: "error"; readonly code: number | null; readonly message: string; readonly fatal: boolean; }
export interface NoticeSegment extends SegmentBase { readonly kind: "notice"; readonly severity: string; readonly title: string; readonly description: string | null; }
export interface UnknownSegment extends SegmentBase { readonly kind: "unknown"; readonly tag: string; readonly raw: unknown; }

export type Segment = TextSegment | ReasoningSegment | ToolCallSegment | DiffSegment
  | PlanSegment | ErrorSegment | NoticeSegment | UnknownSegment;

export type MessageRole = "user" | "agent" | "thought" | "system";

export interface MessageEntry {
  readonly id: string;                 // agent messageId or "local:<n>"
  readonly role: MessageRole;
  readonly segments: readonly Segment[];
  readonly stopReason: StopReason | null;
  readonly createdAt: number;
}

export interface ConversationView {
  readonly finalized: readonly MessageEntry[];  // append-only; sealed once finalized
  readonly tail: MessageEntry | null;           // at most one streaming entry
}

export interface UnknownUpdateRecord { readonly tag: string; readonly at: number; }

/** Context-window occupancy from `usage_update` (no token counts invented). */
export interface ContextUsage {
  readonly contextUsed: number;   // usage_update.used
  readonly contextSize: number;   // usage_update.size
  readonly cost: { readonly amount: number; readonly currency: string } | null;
}

/** Latest usage report: turn totals (`Usage`) or context occupancy. */
export type UsageStatus = Usage | ContextUsage;

export interface ViewState {
  readonly connection: { readonly status: ConnectionStatus; readonly detail: string | null };
  readonly agent: AgentInfo | null;
  readonly protocolVersion: 1 | null;
  readonly capabilities: CapabilityLedger | null;
  readonly projectDir: string;
  readonly sessions: readonly SessionSummary[];
  readonly activeSessionId: SessionId | null;
  readonly sessionTitle: string | null;
  readonly conversation: ConversationView;
  readonly toolCalls: Readonly<Record<string, ToolCallSegment>>;
  readonly plan: readonly PlanEntry[];
  readonly permissions: readonly PendingPermission[];
  readonly commands: readonly AvailableCommand[];
  readonly configOptions: readonly ConfigOption[];
  readonly usage: UsageStatus | null;
  readonly lastStopReason: StopReason | null;
  readonly unknownUpdates: readonly UnknownUpdateRecord[];
  readonly errors: readonly ErrorSegment[];
}
```

Invariants the reducer guarantees:

1. `finalized` is append-only; entry objects are never mutated.
2. At most one message is unfinalized, and it lives in `tail`.
3. Segment ids are stable: text appends per message id, tool calls key on
   `toolCallId`, diffs key on `toolCallId` plus path.
4. Every value is JSON-serializable: no functions, no class instances, no Date.
5. Unknown data is preserved: an unknown tag lands in `unknownUpdates` and an
   `unknown` segment renders an inert placeholder; it is never silently dropped.
6. Length is bounded (section 7.4 caps); truncation sets `truncated: true` or
   appends an explicit marker.
7. Non-`end_turn` stop reasons also produce a system row, so the user sees why
   the turn ended.
8. The usage status is ephemeral: `usage_update` replaces the single
   `usage:current` notice segment and `ViewState.usage` rather than
   accumulating lines, so repeated reports render once. `UsageStatus` is
   either turn token totals (`Usage`) or context occupancy (`ContextUsage`).

Sources of these caps: `src/state/segments.ts:16-18`,
`src/state/unknown.ts:11-12`, `src/state/reducer.ts:46`.

## 9. Security boundaries

### 9.1 Path jail (components 5, 6)

- Roots: the session `cwd` plus optional additional directories, each realpath
  resolved when the client starts (`src/acp/path-guard.ts:49-70`).
- Requested paths must be absolute and NUL-free; the candidate is resolved
  against a root, then realpath-checked. A symlink inside the root that resolves
  outside is rejected; a path is accepted only when the resolved target equals a
  root or starts with `root + "/"` (case-folded on Windows/macOS).
- Writes: an existing file is realpath-checked; a missing file is checked via
  its real parent plus basename, so a symlinked parent is caught and missing
  directories are never created.
- Failures are `-32602` (invalid params). The fs handler additionally rejects
  directories, non-regular files and reads over 1 MiB or writes over 5 MiB.
- Terminal `cwd` uses the same jail and must be an existing directory; command
  and args are spawned without a shell, so agent text cannot inject syntax.
- Hard links cannot be distinguished from regular files by path; they are not
  blocked (documented limitation).

### 9.2 Subprocess lifecycle (component 2)

- stdout carries protocol only; nothing writes to `child.stdin` outside the
  NDJSON stream, and the CLI writes only its own `--help`/`--version`/`--check`
  report to its own stdout (never protocol bytes).
- Shutdown ladder: `stdin.end()`, wait 1000 ms, group SIGTERM, wait 1000 ms,
  group SIGKILL, wait 500 ms; then an orphan sweep and a bounded pipe drain
  (250 ms default; 150 ms in the facade). Idempotent and memoized per child.
- posix: `detached: true` and `process.kill(-pid, sig)` kill the whole group;
  Windows: `taskkill /pid <pid> /T /F` via an arg array.
- Startup timeout (`startupTimeoutMs`, default 45 s, `--check` included) covers
  spawn-to-initialize; expiry is a typed failure that still runs the ladder.
- `SIGINT`/`SIGTERM`/`SIGHUP` and normal process exit route through the same
  shutdown (`installExitGuards`). Live children are force-killed by
  `killAllSync` on the final guard. Uncaught exceptions use Node's default
  handling; startup and runtime errors are caught in the CLI/app and still run
  the stop sequence.
- After exit, pipes are drained for a bounded window so descendants holding them
  open cannot hang the client.

### 9.3 Credential isolation (components 2, 10, 11)

- The client never opens `~/.vibe`, `~/.vibe/.env`, `~/.vibe/logs`, any keyring
  or any OS secret store. `resolveConfigPaths` throws if the config tree would
  resolve inside `<home>/.vibe` (`src/config/paths.ts:147-162`).
- Child env is an allowlist: HOME/PATH/SHELL/TERM/TMPDIR/USER/LOGNAME/LANG/LC_*/
  TZ/XDG_* on posix, the platform shims on Windows, `VIBE_HOME`, plus explicit
  overrides (`src/process/env.ts`). Arbitrary parent variables are dropped, so
  secrets do not leak implicitly. Terminal children use the same allowlist and
  drop sensitive variable names.
- `vibeHomeDir` (`src/process/env.ts`) is the one Vibe home rule: `VIBE_HOME`
  when it is absolute (a leading `~` is expanded), else `<home>/.vibe`. The
  child receives the same value, so the agent and the provider's metadata
  reads cannot use different homes. A relative value is ignored for both.
- The provider alone reads the Vibe home: `discovery.ts`/`limits.ts` take the
  model fields of `model_catalog_cache.json`, `managed_config_cache.json` and
  `config.toml`; `instructions.ts` compares `AGENTS.md`. The mandate audit
  lists those locations and names and scans the source for others.
- Auth failures are surfaced as an instruction to run the official Vibe CLI
  setup; the client never prompts for, stores or forwards a key.
- The logger redacts secret-shaped values before serialization
  (`src/logging/redact.ts`); no environment dump is written.
- Tests plant a decoy `~/.vibe/.env` under a temp HOME and assert it is never
  opened, and assert the config directory guard.

### 9.4 No network, no direct Mistral API

- No server: the program never calls `listen()` and never opens a port.
- No direct Mistral API: no `@mistralai/*` import, no `mistral.ai` API host, no
  API-key handling. Enforced by (a) the dependency allowlist and manifest checks
  in `scripts/audit-mandate.mjs`, (b) ESLint `no-restricted-imports` /
  `no-restricted-syntax` (Mistral SDKs, keyring modules, network modules, shell
  execution, `MISTRAL_API_KEY` reads), and (c) `npm run audit:mandate`, which
  scans `src/`, `opencode-vibe-provider/{src,scripts}/`, `tests/`, `scripts/` and `bin/`
  and checks both package manifests and lockfiles, exiting non-zero on a hit.
- `--check` performs the initialize handshake only: no `session/new`, no
  `session/prompt`, no authentication. Tests prove zero prompts from the fake
  agent's request log.

### 9.5 Untrusted agent output

All agent-authored strings, paths, URIs and terminal output are untrusted.
They are handled as plain text (no HTML rendering, no link auto-open) and
capped at the segment/output limits (sections 7.4, 7.6); no agent string
reaches a shell. Consumers render the capped plain-text view model as text.

### 9.6 Removed live activity surface (archived)

The delegate plugin and Live Activity panel were removed on 2026-12-12; their
security and retention record is archived at tag
`archive/process-docs-pre-v0.2.0` (file `removed-tui-and-delegate.md`).
The current provider security boundary is described by
[SECURITY.md](../SECURITY.md) and `docs/vibe-provider.md`.

## 10. Protocol notes (ACP v1 + vibe-acp)

- **Version.** Always send `protocolVersion: 1`. vibe-acp answers `1`. A non-1
  answer closes the connection with "agent requires ACP protocol vX"; v2 is
  never imported or requested.
- **Advertised client capabilities (actual):** `--check` advertises
  `fs.readTextFile`, `fs.writeTextFile` and `terminal: true`. The provider
  turns those off and advertises `elicitation.form` when OpenCode's form service
  is available. `plan` is not advertised (the reducer still renders plan
  updates if sent). `_meta` auth opt-ins (browser-auth-delegated,
  terminal-auth) are not sent.
- **Agent features gated from the ledger:** `session.load`, `session.list`,
  `session.resume`, `session.fork`, `session.close`, `session.delete`,
  `session.additionalDirectories`, `prompt.image`, `prompt.audio`,
  `prompt.embeddedContext`. The session manager uses load, list, close and
  fork. The provider reads the image flag from the raw agent capabilities.
- **Registered reverse handlers:** `fs/read_text_file`, `fs/write_text_file`,
  all five `terminal/*` methods, `session/request_permission`,
  `elicitation/create` (answers `-32602` without a handler), plus notification
  handlers for
  `session/update`, `elicitation/complete` (ignored), and `"*"` for unknown
  extension notifications (logged, never throws). Unknown requests get
  `-32601`.
- **Closed update union.** The SDK v1 `SessionUpdate` is a closed union: an
  unknown tag is dropped by the SDK router before our handlers. The state store
  adds a total `default` branch that records the tag in `unknownUpdates` and
  leaves state intact for any future transport that delivers it.
- **Replay.** `session/load` requires `loadSession` and replays history as
  `session/update` before responding; the same reducer consumes it.
- **Permission ids.** Options come from the agent (`allow_once`, `allow_always`,
  path-scoped `allow_session_*` / `allow_permanent_*`, `reject_once`). They are
  rendered dynamically. `cancelled` and timeout mean deny.
- **Stop reasons.** `end_turn`, `cancelled`, `max_tokens`, `max_turn_requests`,
  `refusal`; only `end_turn` is silent. JSON-RPC errors (`-32000`
  unauthenticated, `-32800` cancelled, `-31001..-31008` harness errors) are
  typed, user-presentable failures.
- **Cancel.** `session/cancel` is a notification; the pending prompt resolves
  with `cancelled`; pending permissions are answered `cancelled`. The store
  closes the turn on cancel, so trailing `session/update` payloads are dropped
  until the next prompt calls `beginTurn()` (section 7.4).
- **Message size.** Multi-MB NDJSON lines are supported (`maxMessageBytes`
  pass-through); terminal output is truncated by `outputByteLimit` instead.
  JSON arrays/batches are never sent.
- **Non-TTY.** vibe-acp needs no TTY; logs go to files and stderr. The client
  never parses stderr as protocol and never treats non-JSON stdout as anything
  but a fatal protocol error.

## 11. Extension points and non-goals

Non-goals: own agent loop, tool implementations, model routing, prompt history
storage, session database, plugin API, multi-agent fan-out, network transports
(HTTP/WS), ACP v2, OAuth or credential handling, auto-approval.

Extension points that keep the layout: additional reverse-request handlers
registered through `AcpClient.registerRequestHandler`; new `Segment` kinds (the
view-model contract renders unknown kinds as inert placeholders); `_`-prefixed extension
notifications surfaced through `onUnknownNotification`; a future packaging
channel (for example `bun build --compile`) that leaves `src/` untouched.

## 12. Resolved questions

| Question | Resolution | Source |
|---|---|---|
| Does vibe-acp need a TTY? | No; ACP on piped stdout, logs to files | T01 section 3 |
| Which protocol version? | 1, always | T01 section 6; `src/acp/client.ts` |
| Which TUI library on Node 20? | N/A: TUI removed 2026-12-12; historical choice archived | `removed-tui-and-delegate.md` at tag `archive/process-docs-pre-v0.2.0`, T04 section 8 |
| Which SDK API? | `client()` + `ndJsonStream` | T02 section 2 |
| Where do sessions live? | Vibe's own store; load/list, no local DB | T01 section 11 |
| Why not OpenCode internals? | Historical standalone-client rationale; superseded by the provider plugin | `removed-tui-and-delegate.md` at tag `archive/process-docs-pre-v0.2.0`, T03 section 4.2 |
| Is vibe-acp installed here? | Yes, 3.1.2; `--check` passed on 2026-11-23 | `docs/research/vibe-check-output.md` |
