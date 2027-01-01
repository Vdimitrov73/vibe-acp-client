# Security model

vibe-acp-client is a headless ACP client for the official Mistral
Vibe harness (`vibe-acp`): a diagnostic CLI plus the shared facade behind
the OpenCode provider plugin. It is not an agent, a sandbox or a credential store.

## Scope and trust model

- The client trusts `vibe-acp` to be the official harness, installed by the
  user. It talks to it over stdio using ACP v1 JSON-RPC.
- The agent is not sandboxed by this client. It runs with the user's
  privileges, can read what the user can read, and can spawn processes inside
  the project. The client constrains the requests the agent routes through it
  (files and terminals), not the agent process itself; in Vibe local mode the
  agent's builtin tools do not route through the client at all (see "Security
  boundary: agent-side tool execution (Vibe local mode)").
- All agent-authored content (text, paths, commands, output, Markdown) is
  untrusted. It is rendered as text with sanitization, never as HTML and never
  passed to a shell.
- Credentials belong to Vibe. The client never handles them.

## Subprocess lifecycle

- `vibe-acp` is spawned with `node:child_process.spawn`, an absolute executable
  and a literal argument array. `shell` is always false, so no command string
  exists and no shell interpolation is possible.
- stdin/stdout carry ACP NDJSON only. Nothing else in the program writes to the
  child's stdin, and the CLI writes only its own `--help`/`--version`/`--check`
  report to its own stdout (never protocol bytes).
- Shutdown ladder, bounded and idempotent: close stdin, wait 1000 ms, SIGTERM
  the process group, wait 1000 ms, SIGKILL the group, wait 500 ms, then an
  orphan sweep and a bounded pipe drain (250 ms default; 150 ms in the facade).
- posix children are spawned `detached: true` and killed with
  `process.kill(-pid, sig)`, so shells and other descendants die with the agent.
  Windows uses `taskkill /pid <pid> /T /F` via an argument array.
- `SIGINT`, `SIGTERM`, `SIGHUP` and normal process exit route through the same
  shutdown. Live handles are force-killed on the final guard. Uncaught
  exceptions use Node's default handling; startup and runtime errors are caught
  by the CLI / facade consumer and still run the stop sequence.
- A startup timeout (`startupTimeoutMs`, 45 s by default, `--check` included)
  still runs the ladder; a timed-out spawn cannot leave a running child.
- After the child exits, pipe draining is bounded; a descendant holding a pipe
  open cannot hang the client.

## Filesystem path jail

`fs/read_text_file` and `fs/write_text_file` are served only inside the project
root set:

- Roots are the session cwd plus optional additional directories, resolved with
  `realpath` when the client starts.
- Every request is re-validated at use time: absolute path, no NUL bytes,
  resolved against a root, then `realpath`-checked. The resolved target must be
  a root or below it. Comparison is case-folded on Windows and macOS.
- A symlink inside the root that points outside is rejected. A missing file is
  checked through its real parent; the client never creates directories.
- Reads are capped at 1 MiB, writes at 5 MiB; directories and non-regular files
  are rejected. Violations return JSON-RPC `-32602`.
- Terminal working directories use the same jail and must be existing
  directories.

## Terminal execution

- `terminal/create` spawns the requested command with an argv array,
  `shell: false`, a jailed cwd and a filtered environment. No PTY is allocated.
- Output is held in a 256 KiB per-terminal buffer and truncated at a character
  boundary according to `outputByteLimit`.
- Permission gating: terminal/file actions surface through
  `session/request_permission`. The default policy is ask. Dangerous requests
  (tool kinds `execute`, `edit`, `write`, `delete`, `move`, or any option that
  grants a session-wide or permanent scope) are never auto-approved. An
  unanswered request is denied after 5 minutes; `cancelled` is a deny on the
  Vibe side. With no interactive listener, requests are denied immediately.
- `terminal/kill` sends SIGTERM, then SIGKILL after a 500 ms grace; `release`
  kills a running terminal, invalidates its id and is idempotent. All terminals
  are released on session close, shutdown and connection loss.

## Security boundary: agent-side tool execution (Vibe local mode)

The path jail and the terminal handlers above constrain only what the agent
routes through this client. They do not constrain the agent's own tools.

- `vibe-acp` is a separate process. In its local mode (verified against vibe
  3.1.2, 2026-11-24; permission request shape checked in the installed 3.2.7
  source on 2026-12-19: main-session requests carry only the tool call id and
  are enriched from cached tool_call updates) it executes its own builtin tools - `file_system.read_file`,
  `file_system.edit`, `file_system.bash` and the rest - inside the Vibe process,
  with direct filesystem and process access as the user who started it.
- `src/acp/path-guard.ts` and `src/acp/terminal.ts` apply only to ACP reverse
  requests: `fs/read_text_file`, `fs/write_text_file` and `terminal/*`. In vibe
  3.1.2 local mode the harness does not send those requests for its builtin
  tools. Live evidence: in the archived phase-2 live record (tag
  `archive/process-docs-pre-v0.2.0`, file `live-phase2.json`) the model edited
  `hello.txt` and ran a command while `fsWrites=[]` and `terminalCreates=0`;
  vibe's session log for that turn names `file_system.read_file`,
  `file_system.edit` and `file_system.bash`. On win32 the same run recorded
  `acpTerminalObserved=false` (`live-phase4.json` in the same archive).
- Therefore the client's path jail does not constrain Vibe's own tool
  execution. The control point for agent-side operations is Vibe's own
  permission system (`session/request_permission`), which the consumer
  answers (the provider hands it to OpenCode's permission rules; the
  standalone `--check` has no interactive listener and denies): the default
  policy is ask, dangerous operations (tool kinds
  `execute`, `edit`, `write`, `delete`, `move`, or any session-wide or permanent
  grant) are never auto-approved, an unanswered request is denied after 5
  minutes, and a `cancelled` answer is a deny on the Vibe side. The client never
  grants a permission silently and has no auto-approval mode. In the provider,
  OpenCode's rules give the answer, and by default they allow most actions
  without a prompt. That, and the provider's narrow exception for Vibe's own
  approval gate ask before a bridged `mcp_opencode_host.<tool>` call (only for
  advertised tools, with OpenCode enforcing the host tool's own permissions
  afterwards), are documented in the OpenCode provider section below.
- The client cannot sandbox the agent process. That limitation is also recorded
  in the audit's remaining risks. Host-level protection - OS account and
  filesystem permissions, Vibe's own configuration and allow/deny settings, and
  running in a container or VM if needed - is the user's responsibility, not
  this client's.
- The OpenCode provider sets `VIBE_ENABLE_SUBAGENTS=false` in the child
  environment when its `hostTools` allowlist includes `subagent`. Vibe's
  internal `agents.spawn` tool is allow-by-default and never emits
  `session/request_permission`, so the permission bridge and instruction text
  cannot stop it; removing the internal agent tools at config time leaves the
  bridged `mcp_opencode_host.subagent` as the only delegation path. The
  override applies only to provider-spawned `vibe-acp` children and remains in
  effect when the bridge fails to start.
- Details: finding F2 in the archived real-vibe compatibility audit plus its
  section 7 security observations, and the archived live evidence
  `live-phase2.json` / `live-phase4.json` (all at tag
  `archive/process-docs-pre-v0.2.0`).

## Credential isolation

- The client never opens `~/.vibe`, `~/.vibe/.env`, `~/.vibe/logs`, a keyring
  (`keytar`, `libsecret`, `secret-tool`), or any OS secret store. It has no
  authentication flow and never prompts for a key.
- Config and log paths are resolved from the platform directories and refuse
  any location inside `<home>/.vibe` (`src/config/paths.ts`).
- The child environment is an allowlist: HOME, PATH, SHELL, TERM, TMPDIR, USER,
  LOGNAME, LANG/LC_*, TZ and XDG_* on POSIX; the platform shims on Windows;
  `VIBE_HOME` when it names an absolute directory; plus explicit caller
  overrides. Arbitrary parent variables, including
  credential-shaped ones, are dropped. Terminal children use the same allowlist
  and additionally drop names matching `KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH`.
- The client does not read `MISTRAL_API_KEY`, and it is not on the child
  environment allowlist, so it is not inherited implicitly. There is no config
  option that forwards it; only explicit in-process overrides (used by tests)
  can add a variable. Vibe's own `.env` precedence is Vibe's concern.
- Every log record is redacted before serialization: `Bearer` tokens,
  `Authorization` headers, `key=value` secrets, `sk-` keys, long hex strings and
  the literal values of sensitive-looking environment variables. Values are
  held in memory only to scrub them, never written.
- `--check` reports advertised `authMethods` but never authenticates and never
  reads a credential.

## No network server, no direct Mistral API

- The program never calls `listen()`, never opens a port, and never serves HTTP
  or WebSocket. There is no listening socket.
- There is no direct Mistral API usage: no `@mistralai/*` import, no
  `api.mistral.ai` or other Mistral API host, no API-key handling. Model traffic
  exists only inside `vibe-acp`.
- Enforced at build time by:
  1. the dependency allowlist and manifest checks in
     `scripts/audit-mandate.mjs`;
  2. ESLint `no-restricted-imports` / `no-restricted-syntax`: Mistral SDKs,
     keyring modules, network modules, shell execution and
     `process.env.MISTRAL_API_KEY` reads;
  3. `npm run audit:mandate`, which scans `src/`, `tests/`, `scripts/`,
     `bin/` and the provider's `src/` and `scripts/` for forbidden hosts, SDKs,
     key handling, credential stores, Vibe home access outside its allowlist,
     shell execution and network modules, and exits non-zero on any hit.

## `--check` is prompt-free

`--check` discovers the executable, spawns it, performs the ACP `initialize`
handshake, prints the negotiated version, agent info, capabilities and auth
methods, then shuts down. It never sends `session/new`, never sends
`session/prompt`, never authenticates, and is bounded by the configured
`startupTimeoutMs` (default 45 s).
Integration tests assert the zero-prompt property from the fake agent's request
log.

## Log handling

- One file: `<configDir>/logs/app.log`, created with mode 0600 (best effort on
  Windows), rotated once at 1 MiB to `app.log.1`.
- No environment dumps, no credential values, redaction before serialization.
- The log is never written to stdout or stderr; the ACP protocol stream is
  unaffected by logging.
- Crash diagnostics include versions, capability state and the child's stderr
  tail, not secrets.

## Known limitations

- The agent is not sandboxed. It runs as the user and can perform actions
  outside the client's fs/terminal handlers using its own code and permissions.
  The path jail only constrains requests routed through ACP; in Vibe local mode
  the agent's builtin tools bypass it entirely (see "Security boundary:
  agent-side tool execution (Vibe local mode)").
- Hard links inside the project cannot be distinguished from regular files by
  path, so they are not blocked. The jail is path-based.
- Permission approvals are a UI-level control. They depend on the harness
  honoring `session/request_permission`; a malicious or broken agent could act
  without asking. Run only the official harness from a trusted install.
- `permissionPolicy` accepts only `"ask"`. There is no auto-approval mode
  (the provider's narrow `mcp_opencode_host.<tool>` gate-ask exception is
  described in the OpenCode provider section below).
- Config and log permissions rely on POSIX mode bits; on Windows they are
  best-effort.
- No code signing, reproducible-build attestation or update channel exists yet.
- Live provider turns against the real harness ran in December 2026
  (evidence in `docs/qa/`), the fake agent covers protocol behavior, and the
  real `--check` covers the handshake. No independent security audit has
  been performed.
- A hostile project checkout can contain files that the agent reads or executes
  once the user approves. Treat the project directory as untrusted input.

## Reporting a security issue

Do not open a public issue with exploit details, credentials or full logs.
Report privately to the maintainer of this repository (for example a private
security advisory on the hosting platform) with:

- client version (`node dist/cli/main.js --version`), OS, Node version;
- the observed behavior and a minimal reproduction;
- relevant redacted log lines and the fake-agent scenario, if applicable.

Never include API keys, tokens or the contents of `~/.vibe`.

## OpenCode provider plugin (vibe-agent)

> **Removal note (2026-12-12):** the former delegate plugin
> (`opencode-plugin/`, tool `delegate_to_mistral_vibe`) and its Vibe Live
> Activity panel were removed. The guarantees below are the ones that carry
> over to the provider plugin, which exposes the same ACP core as a native
> OpenCode provider. It adds no agent loop, no model routing, no network
> server (sole exception: the host-tools bridge's local IPC endpoint under
> the temp directory, no TCP), no shell-string execution and no credential
> access. Operator documentation: `docs/vibe-provider.md`.

- The settings that choose what gets executed (`binary`, `args`,
  `bridgeBinary`) and the other security-sensitive ones (`allowPayg`,
  `thinking`, `thinkingByModel`, `hostTools`) are read only from
  the user-global `vibe-agent.json`. Passed as plugin options, which a project
  config can supply, they are refused with a warning.
- F2 is unchanged and never weakened: Vibe local mode runs its own builtin
  tools (`file_system.read_file`, `file_system.edit`, `file_system.bash`,
  ...) inside the Vibe process under the OS permissions of the user. The ACP
  `fs/*` and `terminal/*` handlers are not invoked for them, and neither the
  path jail nor any session-workspace containment sandboxes them. The
  control point is Vibe's own permission system, surfaced through the
  provider's bridge. Never describe a session as sandboxed.
- Permission bridge: OpenCode's permission rules decide every Vibe
  `session/request_permission` for a native tool. The user sees a prompt only
  when a rule says `ask`. OpenCode's base policy allows everything except
  reading `.env` files, so without an `ask` rule even a dangerous request is
  granted with no prompt; docs/troubleshooting.md, "No permission prompt
  appears", has the rules to add. Calls that Vibe's own approval policy allows
  never become a request, so no OpenCode rule applies to them. Sparse
  requests (vibe 3.2.7 sends only `toolCallId` for main-session calls) are
  enriched from the tool-call details streamed earlier as `session/update`
  notifications; resources come from structured raw-input fields (`file_path`,
  `command`, `url`, `pattern`, `query`, `name`), never from the prose title
  except for the documented kind fallback. File paths outside the session cwd
  assert `external_directory` for the parent-directory glob first, matching
  OpenCode's built-in file tools. The answer is capped at the request's own
  one-time (`allow_once`-class) option, never `allow_always`, session,
  permanent or path-scoped; `save: []` is sent on every assert so nothing is
  persisted; an ACP tool kind the mapping does not know is denied without
  prompting; deny, abort or timeout answers `cancelled`, which Vibe reads as
  deny. The provider adds no auto-approval of its own for native tools; its sole
  automatic allow is Vibe's own gate ask for a bridged host tool
  (`mcp_opencode_host.<tool>`), answered allow only when `<tool>` was
  advertised to that session. OpenCode then runs the host tool under its own
  permission checks, and unadvertised or unknown names are denied.
- Child environment: the `buildChildEnv` allowlist only, plus explicit
  overrides. No credential-shaped variables and no `MISTRAL_API_KEY`.
- Vibe home: the plugin reads the model fields of `model_catalog_cache.json`,
  `managed_config_cache.json` and `config.toml`, and compares `AGENTS.md` with
  the instruction block OpenCode forwards. It parses nothing else in them and
  never logs, stores or sends their other contents. It never opens the Vibe
  `.env`, its token files, a keyring or an OS secret store.
  `npm run audit:mandate` checks the source for other locations and file names.
- Untrusted output: Vibe-authored text is sanitised and capped where it is
  logged or republished; status comes from ACP prompt results and the abort
  signal, never from a process exit code.
- Lifecycle: the facade owns one `vibe-acp` subprocess per session with a
  bounded shutdown ladder; plugin unload registers only the exit-only reap
  guard (`installReapOnlyGuard`) — no signal handlers, and the host's
  `process.exitCode` is never mutated.
- Approval decisions and Vibe's own allow/deny configuration remain the
  user's responsibility. The provider does not sandbox the agent, does not
  store credentials and does not bypass approvals.

## B1: advisory reachability in provider production dependencies

Origin: the independent audit, B1 (lines 34-39), archived at tag
`archive/process-docs-pre-v0.2.0`.
Full trace: `docs/plan/20261216-v020-source-release/research/b1-reachability.md`
(plan 20261216-v020-source-release, task T03).

`npm audit --omit=dev` in `opencode-vibe-provider/` reports **16
vulnerabilities: 15 moderate, 1 high (tar)**, all hanging off
`@opencode/plugin` (lock-resolved **2.5.1**, satisfies `^2.0.0`) ->
`@opencode/util` -> {`@npmcli/arborist`, `@npmcli/config`, `glob`,
`minimatch`, `pacote`} -> {`@npmcli/map-workspaces`,
`@npmcli/metavuln-calculator`, `npm-packlist`, `ignore-walk`, `sigstore` ->
`@sigstore/tuf` -> `tuf-js` -> `@tufjs/models`, `tar` (via pacote)}. The
high one is `tar <=8.0.1` (lock-resolved 7.5.24); `glob` and `minimatch`
have no fix available. The root package reports 0 vulnerabilities.

### Verdict (three-state: confirmed unreachable / unproven / reachable)

**Confirmed unreachable.** No reachable path exists from
`opencode-vibe-provider/src` into any of the 16 flagged packages. The
vulnerable modules are installed under `node_modules/` but are never
imported by any module the provider executes, so their vulnerable functions
cannot run with provider-driven input. Evidence (file:line):

- Every bare import specifier in `opencode-vibe-provider/src/**` is one of
  `@opencode/plugin` (`src/index.ts:26`, `src/publish.ts:8`),
  `@opencode/client` / `@opencode/client/service`
  (`src/form-service.ts:21-22`), `vibe-acp-client/vibe`, and
  type-only `@ai-sdk/provider` (elided by tsc; zero runtime references in
  `dist/`). A scan for `@npmcli/*`, `tar`, `glob`, `minimatch`,
  `@opencode/util` over `src/**` returns no matches.
- `@opencode/plugin@2.5.1` root `.` export -> `dist/promise/index.js`,
  whose transitive closure is `{dist/promise/index.js,
  dist/promise/plugin.js}` with `plugin.js:1-3` an identity `define()`;
  bare imports only `@opencode/schema/*`. The only files referencing
  `@opencode/util` are `dist/host.js:5` and `dist/source.js:4`, exposed
  via the `./host` subpath, which the provider never imports.
- `@opencode/client@2.5.1`, `@opencode/protocol@2.5.1` and
  `@opencode/schema@2.5.1` dist contain no reference to `@opencode/util`,
  `@npmcli/*`, `tar`, `glob`, `minimatch` or `pacote`.
- Built `dist/index.js` transitive closure (28 files) has bare specifiers
  exactly `{"@opencode/client", "@opencode/client/service",
  "@opencode/plugin", "vibe-acp-client/vibe"}`; `src/bridge.mjs:34-36`
  imports only `node:fs`, `node:net`, `node:process`; no `createRequire`
  anywhere in src/dist.

### Commands and versions used

Re-run 2026-12-16 in the release clone (Linux): `node --version` ->
**v22.24.0**, `npm --version` -> **9.2.0**;
`cd opencode-vibe-provider && npm audit --omit=dev` -> exit 1,
`metadata.vulnerabilities` = `{info:0, low:0, moderate:15, high:1,
critical:0, total:16}`; `--json` advisory list inspected;
`package-lock.json` read-only for resolved versions
(`@opencode/plugin` 2.5.1, `tar` 7.5.24). The original T03 trace ran on
Node v20.19.2 / npm 9.2.0 and resolved the same lockfile and counts.

### No dependency change; audit re-run policy

No dependency, lockfile or source change was made for B1, and
`npm audit fix` / `npm audit fix --force` was **not** run and must not
be. `npm audit --omit=dev` in `opencode-vibe-provider/` must be re-run
whenever `@opencode/plugin` updates (the `^2.0.0` caret range pulls new
copies) and the verdict re-evaluated.

### Boundary of this verdict

The verdict covers `opencode-vibe-provider` production code only
(`src/**`, built `dist/**`, `package.json`, `package-lock.json`) plus the
root facade package. The OpenCode host process may load
`@opencode/plugin/host` -> `@opencode/util` from its own `node_modules`
when running host-side plugin plumbing; that host-side copy is outside
the provider package and was **not** audited here. If the threat model is
widened to the whole OpenCode process, this must be re-audited against
the host's lockfile. This section narrows no existing guarantee above.
