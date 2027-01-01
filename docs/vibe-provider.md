# OpenCode provider: vibe models as native OpenCode models

`opencode-vibe-provider/` is the OpenCode v2 plugin package in this
repository. It registers Mistral Vibe as an ordinary OpenCode provider,
`vibe-agent`: every
model alias the installed `vibe-acp` advertises becomes a selectable OpenCode
model (`vibe-agent/<alias>`), each advertised thinking level a variant
(`vibe-agent/<alias>#high`). Picking a Vibe model in the model menu, in an
agent definition, or with `opencode run --model vibe-agent/<alias>` is all
the interaction needed; no delegation prompt is involved.

The mechanism follows the public reference package
`opencode-vibe-agent` (PVLPM): discovery from a throwaway vibe-acp session,
models published through the provider editor, and an AI SDK `LanguageModelV3`
backed by the ACP runtime. This implementation differs in defaults and
surfaces: the host-tools bridge exists but is off by default behind a
file-only allowlist (Phase 3, D4; see Limitations below), and title
requests are answered by a provider-scoped hook
(cached Vibe title or first user line, no model call) since Phase 0. Each
OpenCode session gets one
persistent `vibe-acp` through the shared facade (`vibe-acp-client/vibe`)
— seeded once with the flattened conversation, then fed only new user
messages — with the model (and variant) selected via
`session/set_config_option`; requests without a session id fall back to one
ephemeral session per call. Vibe keeps its own
agent loop and tools; OpenCode keeps sessions, permissions UI and accounting.

## Install (executed by the user)

Two install modes are supported:

1. **Recommended: npm.** OpenCode resolves the published
   `opencode-vibe-provider` package and its published `vibe-acp-client`
   dependency. Add the plugin package name in OpenCode's global configuration.
2. **Git source checkout.** Clone a tag, build both packages with
   `npm run setup`, then register the provider by absolute checkout path.

Both packages require Node.js >= 22.19.0 (the provider's OpenCode v2 host SDK
`@effect/platform-node`/`undici` 8 dependency declares that floor).

### Recommended npm install

Back up `~/.config/opencode/opencode.json` (or `opencode.jsonc`), add the
provider package next to any existing plugins, and restart OpenCode:

```json
{
  "plugins": [
    {
      "package": "opencode-vibe-provider",
      "options": { "concurrency": 2 }
    }
  ]
}
```

The optional diagnostic CLI can be run with
`npx vibe-acp-client@0.5.12 --check` without a global install.

### Source checkout

```sh
npm run setup    # root ci/build, provider ci/build plus local facade overlay
cd opencode-vibe-provider
npm test         # headless verification
```

The provider depends on the published `vibe-acp-client@^0.5.12` package.
`scripts/setup-source.mjs` packs the freshly built local root tarball and
installs it over the provider's `node_modules/vibe-acp-client` copy with
`--no-save --ignore-scripts`, so a source checkout always runs its own root
code without changing the committed manifest or lockfile while preserving the
locked dependency versions. Build the root first so the overlay contains the
latest `dist/`.

Then back up `~/.config/opencode/opencode.json`, add a
`plugins` entry next to any existing entries, and restart OpenCode:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-vibe-provider",
      "options": { "concurrency": 2 }
    }
  ]
}
```

Full install, prerequisites, Windows/WSL and uninstall notes:
[`../README.md`](../README.md) and [`opencode-vibe-provider/README.md`](../opencode-vibe-provider/README.md).

Options (all optional). Set them as plugin options or in `vibe-agent.json`,
except those marked file-only:

| Option | Meaning |
|---|---|
| `binary` | Absolute path to the `vibe-acp` executable (must exist; otherwise ignored and the facade discovery chain is used). File-only in `vibe-agent.json`; refused as a plugin option with a warning. |
| `args` | Extra argv for `vibe-acp` (list of strings). File-only in `vibe-agent.json`; refused as a plugin option with a warning. |
| `bridgeBinary` | Optional Node.js executable used to run the host-tools bridge (absolute path or PATH name, resolved at activation; an invalid value disables the bridge with a notice). File-only in `vibe-agent.json`; refused as a plugin option with a warning. |
| `hostTools` | Host-tool allowlist for the bridge: a list of OpenCode tool names, or `null`/absent to disable it. File-only in `vibe-agent.json`; refused as a plugin option with a warning. |
| `prestart` | Warm at most one spare `vibe-acp` child for the workspace at activation; `true` by default, `false` disables it. A session in that directory adopts the spare and warms the next one. A failed or exited spare is never restarted in a loop; the next real session cold-spawns normally. |
| `idleTimeout` | Minutes of continuous session idleness before the session's `vibe-acp` child (and an unadopted prestart spare) is retired; default `5`. Must be a positive number, `0`, or `false` to disable. Idleness excludes running/queued turns, in-flight bridged calls and pending elicitations/questions. |
| `minVersion` | Runtime floor for the outdated placeholder (default `3.2.0`); `null` disables the check. |
| `idleTimeoutMinutes` | Legacy alias for `idleTimeout` (same default `5` minutes; `false`/`0` never retires). |
| `concurrency` | Parallel model calls (one subprocess each); default 2, invalid values fall back to 2. |
| `startupTimeoutMs` | Budget for the full spawn plus ACP `initialize` handshake of a child; default 45000 (45 s, matching the facade default and accommodating slow Windows cold starts). Applies to discovery children too. On expiry the hung child process tree is killed and a clear timeout error is surfaced. Invalid values are ignored with a warning. |
| `promptIdleTimeoutMs` | Silence window for a streaming prompt before it is cancelled (default 300000, the facade default; invalid values are ignored with a warning). Turns with ongoing updates are not bounded by total duration. |
| `elicitationUnseenGraceMs` | Seconds-converted ms a Vibe question form may stay unanswered before the bridge cancels it and lets Vibe continue in chat (default 120000; see F13 limitation below). |

## Discovery

At activation the plugin runs discovery once, in a throwaway session in the
server process's working directory: `initialize`, `session/new`, then for
each advertised `model` choice a `session/set_config_option` switch and a
read-back of the advertised `thinking` choices and the model's default level.
One `vibe-acp` child serves every model, because its cold start dominates
discovery time. If that session does not confirm a model switch, or displays no
usable default for the model, that one model is read again in a fresh
short-lived child; if that yields no default either, its levels are published
without one. No prompt is ever sent, so discovery is never billable. Discovery
children are reaped with the provider's other children, and unloading the
plugin kills a running background refresh without caching its partial result.
Results are cached for 6 hours in
`vibe-agent-catalog.json` (config dir) with a key that includes the resolved
`vibe-acp` binary path and mtime, the Vibe `config.toml` path and mtime when
present, and the cache schema version. A fresh matching entry skips discovery.
A valid but stale entry (TTL expired, or the key changed because `config.toml`
was edited, `vibe-acp` was upgraded, or the schema version was bumped) is
still served immediately on startup, and one deduplicated non-blocking
background probe refreshes the cache file atomically; probes are skipped when
the cache file was updated within the last few seconds so concurrent project
directories do not stampede the runtime. Only a missing or malformed cache
awaits synchronous discovery. An explicit refresh bypasses the cache and awaits
a synchronous rebuild: `npx vibe-acp-client --refresh-catalog` removes the
cache file, and `VIBE_REFRESH_CATALOG=1` forces the next provider activation to
rebuild it.

ACP publishes no context lengths and advertises most models under both
their canonical name and their alias. Discovery therefore also reads Vibe's
model metadata — the model catalogue cache (`max_context_length`, vision,
aliases) and the `[[models]]` name/alias/context/image fields from the
managed-config cache and local `config.toml` (model fields only; nothing
else in those files is read or logged). Alias/name pairs collapse to one
published model (preferring the alias), and the context limit and image
capability come from that metadata, falling back to OpenCode defaults.

Failure degrades instead of failing activation: a missing/unstartable
runtime publishes one placeholder model, `vibe-agent/vibe-not-installed`,
and a runtime below the floor publishes `vibe-agent/vibe-outdated`. Selecting
either streams the install/upgrade command as the reply and spawns nothing.

## What a call does

1. The `model.request` hook stamps the OpenCode session's directory on the
   request headers; the language model runs the call there (falling back to
   the server cwd when the session lookup fails).
2. **Persistent sessions (Tier 2):** when the request carries an OpenCode
   session id, the call runs on that session's reused Vibe session
   (`src/sessions.ts`). The first turn seeds it with the flattened
   conversation (system block first, then user/assistant/tool transcript;
   reasoning parts are not forwarded, file parts degrade to
   `[attachment: <media type>]` labels); later turns deliver only
   undelivered user messages, tracked by count + per-message hash.
   `setModel`/`setConfigOption("thinking", …)` are applied only when they
   change. Idle sessions retire after `idleTimeout` (default 5 minutes) to
   a tombstone; the next message spawns a fresh child and reopens via
   `session/load`, and a failed resume re-seeds with one warning. A
   turn that throws after its prompt was sent poisons the entry (next turn
   re-seeds instead of risking a replay). Requests without a session id
   fall back to the pre-Tier-2 ephemeral path: one throwaway session per
   call with the full flattened prompt.
3. **Compaction mirroring:** the deterministic compaction hook also records
   what the checkpoint covered. The next turn whose request opens with
   OpenCode's `<conversation-checkpoint>` first asks Vibe to `/compact`
   once per checkpoint (best-effort: a failure shows one warning and is not
   retried, since each attempt may be billed; an aborted one runs again on
   the next turn), then delivers the swallowed messages
   followed by the post-checkpoint ones — so Vibe's native compaction
   (your `auto_compact_threshold`) does the heavy lifting inside the
   session, and the published 1M context is real, not a flattening cap.
   Later requests still open with the same checkpoint; once it has been
   delivered they are ordinary turns that send only the new messages.
4. Thought chunks stream as `reasoning` parts, Vibe's tool calls/results
   as provider-executed `tool-call`/`tool-result` parts (announced and
   settled exactly once), and a Vibe `plan` as a synthetic `todowrite`
   pair (Phase 1). Usage reports context occupancy beside accumulated
   output: the final internal call's prompt reconstructed from cumulative
   `usage_update` brackets (lower-bounded by Vibe's own `used` measurement
   when a bracket cannot be proven), output as a reset-safe delta from a
   carried baseline; stop reasons map deliberate ends to `stop`. Session
   spend is tracked beside the counters (`usage_update.cost` when Vibe
   reports it, else reconstructed at the host `mistral` provider's prices)
   and published on the provider RPC (`rpc.opencode-vibe-provider.cost`);
   a bounded log file and deduped notices (`pending`/`notice`) carry
   diagnostics to stderr, `opencode-vibe-provider.log` in the host log
   directory, and RPC surfaces. Vibe permission requests follow strict bridge
   rules: the facade enriches a sparse request (vibe 3.2.7 main-session calls
   carry only `toolCallId`) from cached `session/update` tool-call details,
   including `_meta.tool_name`. Known tool names map first with structured raw
   input fields (`file_path`/`filePath`, `command`, `url`, `pattern`, `query`,
   `name`), preferring `file_path` when only one alias is present and denying
   conflicting non-equal aliases; unknown tools fall back to the kind table,
   and a structured http(s) `url` maps to `webfetch`. File paths outside the
   session cwd (including paths inside cwd whose symlink target resolves
   outside) assert `external_directory` for the parent-directory glob before
   the action.
   Every assert uses `save: []` and one-time-only answers; anything else is
   denied without asking. OpenCode's rules decide each assert, so a prompt
   appears only where a rule says `ask`; its base policy allows everything
   except `.env` reads. Deleted OpenCode sessions dispose their Vibe
   session immediately.

## Limitations (vs. the reference provider)

- **Older Vibe versions may share thinking preferences between sessions.**
  Vibe 3.2.10 applies the model and thinking level to the current session only
  (read in its source, not tested live). Earlier versions may save them to the
  shared user configuration, where parallel sessions can overwrite each other;
  the provider does not isolate that. It clamps requested levels against live
  advertised options and warns on fallback. After a fallback the requested and
  effective thinking levels may differ; the effective level is not claimed
  unless confirmed by agent state.
- **Sessions are persistent per OpenCode session, with a seed ceiling:**
  steady-state turns deliver only new user messages, but a first turn (or a
  re-seed after retirement/resume failure) flattens the whole conversation
  under the context-scaled cap above; a history larger than that cap seeds
  truncated. Assistant/tool turns are not re-delivered incrementally —
  Vibe already has its own replies in its session history.
- **Host-tools bridge is off by default (Phase 3, D4).** Setting
  `hostTools` in `vibe-agent.json` to a list of OpenCode tool names
  (file-only setting) declares a private per-session MCP bridge
  (`opencode-host`): Vibe spawns `bridge.mjs`, which parks each
  host-tool call back to this plugin over a local socket/named pipe
  (HMAC session token in env only). On POSIX the socket is owner-only
  (`0600`, nested directory `0700`); each connection is capped at 4 MiB
  per frame and 8 MiB buffered partial input, the listener accepts at most
  64 connections, and an unbound connection is closed after a 5 s handshake
  timeout. A newer valid hello for an already-bound session replaces the old
  socket (reconnect), and ownership-aware cleanup keeps the stale socket's
  close from deleting the new binding. The child `bridge.mjs` enforces the
  same 4 MiB frame and 8 MiB buffered-input limits on both its stdio and
  plugin-pipe paths, terminating cleanly on oversized or unterminated input.
  Overflow, timeout, disconnect and shutdown destroy the socket and release
  its bound session state. The first parked call ends the
  stream with a non-provider-executed tool-call; OpenCode executes the
  native tool and the continuation request resolves the park (one park
  per turn; a policy `ask` on a bridged tool is rejected with the policy
  fix named, since nobody can answer it inside Vibe's MCP bound). Vibe's own
  gate ask before calling a bridged host tool (`mcp_opencode_host.<tool>`) is
  allowed when `<tool>` was advertised to the session; OpenCode runs the real
  host tool afterwards under its own permission checks. The permission bridge
  stays active while a call is parked and through the resumed turn, so asks
  made there still reach OpenCode; an abandoned park's turn is denied. When
  `subagent` is in
  the allowlist, every spawned `vibe-acp` child also gets
  `VIBE_ENABLE_SUBAGENTS=false`. That environment layer outranks user and
  project Vibe config and removes Vibe's internal `agents.*` tools (including
  `agents.spawn`, which is never sent through the ACP permission bridge), so
  the bridged `mcp_opencode_host.subagent` is the only delegation path. The
  override still applies when the bridge cannot start, preventing an invisible
  internal fallback, and activation emits a combined notice that the bridge is
  unavailable and internal Vibe subagents remain disabled; standalone Vibe CLI
  use is unaffected.
  Background subagent results arrive as wakes (committed ids persisted,
  replays refused); a message typed mid-turn steers (cancels) the live
  turn - a steer withdrawn from the inbox before the turn is accepted
  does not fire (N6). Lists are fixed when a Vibe session opens. The interpreter Vibe
  spawns `bridge.mjs` under is resolved absolutely at activation (N5,
  2026-12-13): `VIBE_AGENT_BRIDGE_BINARY` override if it resolves to an
  executable, else `node` on PATH, else the standard per-platform Node
  install locations - never `process.execPath` (under a packaged host
  that is not Node) and never the bare string `"node"`. When no Node
  resolves, the bridge stays disabled with a notice naming the reason
  and the provider keeps serving. The four D4
  live-verification points passed on 2026-12-12 in an isolated
  interactive instance (`docs/qa/phase3-d4-live-verification.md`:
  park/continuation, wake exactly-once, inbox id == carrying message
  id by direct same-run comparison, permission-ask rejection).
  Default-off remains the recorded owner decision (roadmap D4), not a
  pending verification. There is no automatic mode: only tools named in
  `hostTools` are offered. Fake-agent coverage is in the unit suites. This D4
  record is distinct from F13 elicitation delivery (roadmap
  section 14).
- **Lineage branches are native when mappable (Phase 3; boundary
  semantics completed in N4, 2026-12-13).** Journal
  entries (`{id, covers}`) are captured from `session/load` replays and
  persisted. Host fork events carry a `{type: "before"|"through",
  messageID}` boundary plus the parent session: `through` keeps the
  boundary's journal entry, `before` the last entry ending before it,
  and the child session adopts the forked Vibe session trimmed on its
  first turn (the parent is untouched). Reverts remove the entry
  containing the target (`_rewind/to` drops that entry and after;
  `restoreFiles: false` - OpenCode owns the tree). Other providers'
  turns catch up in one prompt instead of re-seeding. Unmappable
  boundaries (including inside a packed seed entry with no edge) fall
  back to a seeded restart with a visible notice. So does any boundary
  after an OpenCode compaction, because journal entries no longer match
  the compacted message list.
- **Prestart spare (Phase 3, Wave 3 defaults).** One warmed `vibe-acp`
  child is held per activation for the directory sessions actually spawn in
  (only when runtime resolution succeeds); a same-cwd session adopts it and a
  replacement warms behind. It rides the same `idleTimeout` clock as
  sessions. A failed or exited spare is not retried in a loop; the next real
  session cold-spawns normally. `prestart: false` disables it.
- **Image input is capability-gated (Phase 2).** When the runtime
  advertises `promptCapabilities.image` and the model is not
  catalogue-marked text-only, delivered messages carry real ACP image
  blocks (accepted types only, <=10 MiB decoded each, <=8 per prompt;
  anything else stays an `[attachment: ...]` label, marked not-sent for
  unsupported image types). Payloads are stored content-addressed in
  `vibe-agent-attachments/` (config dir) and referenced by hash in session
  rows; a missing/corrupt payload refuses the turn rather than sending a
  degraded prompt. Ephemeral calls forward the same way.
- **Compaction is host-side and deterministic.** OpenCode's `compaction`
  hook is answered from the request itself (objective + carried previous
  summary + latest asks; adapted from PVLPM/opencode-vibe-agent, see the
  package NOTICE) with no model call and nothing stored. Title requests are
  answered by the provider's `title` hook (Vibe's cached session title when
  it has arrived, else the first user line; a later Vibe title replaces the
  host title only while the host still shows the plugin-owned one, so a
  user rename wins). The flattened-task cap scales with each
  model's published context (≈3 chars/token, hard-capped), so formal
  OpenCode compaction — not silent truncation — bounds long sessions.
- Cold start per session (and per resume): a session's first turn pays one
  `vibe-acp` spawn and handshake; later turns on the persistent child do
  not. Ephemeral fallback calls pay it every call.
- **Discovery is cached for 6 hours** in `vibe-agent-catalog.json` (config
  dir), keyed by the configured binary (or the default resolution chain),
  the resolved binary path and mtime, the Vibe `config.toml` path and mtime
  when present, and the cache schema version;
  a valid stale entry (expired TTL or changed fingerprint) is served
  immediately while one deduplicated background probe refreshes the cache
  atomically, and refreshes are suppressed for a few seconds after a cache
  write to avoid a multi-directory stampede. Thinking levels come from
  `_meta.thinking_levels` when advertised, else a per-model switch during the
  one uncached discovery. `--refresh-catalog` or `VIBE_REFRESH_CATALOG=1`
  forces a synchronous rebuild. Published output limits come from
  the host's `mistral` models.dev record when it claims the model (exact id,
  then a unique agreeing alias), else OpenCode's 32,000 default.
- **Per-turn reuse/rebuild diagnostics (Phase 1).** Every settled logical
  turn records one fixed-vocabulary reason (`reused`, `adopted_prewarm`,
  `created_initial`, `resumed_loaded`, `rebuilt_transcript_diverged`,
  `rebuilt_history_unplaced`, `rebuilt_load_failed`,
  `rebuilt_fork_fallback`, `continued_parked`, `refused_unproven`,
  `refused_stale`) and outcome (`ok`, `failed`, `aborted`, `refused`). A
  parked turn stays open until its continuation settles; steer follow-ups do
  not add duplicate records. The bounded in-memory ring (50) is exposed as
  `rpc.opencode-vibe-provider.turns` and the optional `turn` event. Setting
  `VIBE_ACP_DEBUG` to an absolute path appends JSONL records containing only
  the enums, a small sequence number, and a duration bucket - never prompt
  text, paths, session ids, model/config values, environment values, or
  error text. File writes fail open after one warning, stop at a 1 MiB cap,
  and never fail a model turn. `npx vibe-provider-trace <trace-file>` (or
  the package `./trace` export) prints counts by reason and outcome and skips
  torn or malformed lines.
- **TUI toast entrypoint (Wave 4).** `exports["./tui"]` loads
  `dist/tui.js`, a pure Node ESM entrypoint that shows at most one startup
  toast titled `Vibe Agent`: an `error`/`warning` with the install or upgrade
  command when `vibe-acp` is missing/outdated, or a `warning` naming the
  ignored entries in `vibe-agent.json`. Healthy installs show nothing. It
  also relay-subscribes to the provider RPC notice channel (subscribe, then
  replay `pending`, deduped) so server-side warnings such as exhausted
  allowances and a degraded host-tools bridge appear once without repeating
  startup checks.
- **Bundled host-tools skill (Wave 2).** The package ships
  `skills/vibe-agent-host-tools/SKILL.md` and registers it in-process through
  OpenCode's `ctx.skill.transform` during activation (nothing is written to
  user skill folders). The skill tells Vibe which bridged
  `mcp_opencode_host` tools to prefer (`todowrite`, `skill`, `question` when
  bridged, `subagent`) and how to delegate with `subagent` (host-native
  spawning while configured and advertised, never Vibe's internal agents
  namespace in that mode; when host subagents are not configured, Vibe's
  internal subagent tools remain the normal delegation path; background
  execution, no polling, exact `provider/model` or `provider/model#variant`).
  When the host skill registry API is absent,
  activation continues and one `skill.disabled` notice is logged.
- **Settings live in `vibe-agent.json`** (global OpenCode config dir:
  `OPENCODE_CONFIG_DIR`, else `XDG_CONFIG_HOME/opencode`, else
  `~/.config/opencode`) and win over plugin options for shared keys
  (`prestart`, `idleTimeout`,
  `minVersion`, `idleTimeoutMinutes`, `concurrency`, `startupTimeoutMs`,
  `promptIdleTimeoutMs`, `elicitationUnseenGraceMs`, `elicitationTransport`).
  `binary`, `args`, `bridgeBinary`, `allowPayg`,
  `thinking`, `thinkingByModel` and `hostTools` are file-only:
  set in plugin options they are refused with a warning naming the file, so
  a cloned project cannot choose what gets executed or relax them. `thinking`/`thinkingByModel` set the
  published default variant; an unadvertised level is clamped to the nearest
  advertised level (upward first, then downward) with a visible warning.
  Runtime turns (persistent and ephemeral) resolve thinking against the live
  session's advertised levels, pin the live default when known, and fall back
  once per session/model when Vibe rejects a write for the advertised
  thinking option/value (for example because config or admin TOML pins that
  level), proceeding once without replaying the prompt; unrelated config
  rejections still fail. Requested and effective thinking levels may differ
  after fallback, and the effective level is not assumed unless agent state
  confirms it. `allowPayg` gates PAYG draw (Phase 2,
  default false - see Trust boundary); `hostTools` as a name list enables
  the Phase 3 bridge for exactly those tools (absent/null = off).
- **Durable sessions (Phase 2).** Delivery lineage (canonical prompt
  fingerprints = SHA-256 over rendered text + ordered image identities),
  journal counts, inflight markers, usage baselines, spend and titles
  persist in `vibe-agent-sessions.json` (config dir, capped at the 50 newest
  rows by `updatedAt`, with inflight and then stale rows kept first) -
  ids/counts/hashes/references only, never message text. Pending fork and
  revert cuts and journal ids filled by `ensureJournalIds` loads are persisted
  atomically with the row so branch operations survive reload/restart. An inflight
  marker is written before dispatch; pre-admission refusals (such as a
  `-32602` before Vibe worked on the prompt) unmark,
  stale-turn refusals cancel-and-resend under bounded backoff, and any
  other interrupted turn must be proven against a `session/load` replay
  (count + tail) before anything is sent again. A turn still in flight at
  shutdown keeps its marker, so the next start verifies it the same way. Behind-checkpoint texts
  remain memory-only: a restart between compaction and its turn re-seeds.
  Saves take an exclusive cross-process lockfile and poll synchronously
  (`Atomics.wait`) for at most `lockWaitMs` (default 5 s); under contention
  with another process sharing the config directory this blocks the provider
  event loop until the save completes or fails closed. The synchronous
  read/merge/write/rename sequence is retained for atomicity; a smaller
  asynchronous redesign was not justified without evidence of real lock
  contention. Each process saves only the rows it changed, so processes
  sharing one `vibe-agent-sessions.json` (for example, the Desktop app plus
  `opencode serve`) keep each other's sessions; two processes driving the
  same session are still last-writer-wins, because rows are loaded once per
  process. A missing file reads as empty; lock or sharing errors are retried
  briefly and then fail the turn with nothing sent. A damaged row affects
  only its own session: optional fields are left out, a row without its core
  fields is dropped and re-seeds, and a row that may hold an unproven
  delivery is kept as refused.
- **Allowance gate (Phase 2, see Trust boundary).** Before the first
  prompt of a session (and after model changes) the provider reads
  `_identity/read` + `_account/read` and fails closed unless the account
  is ready, on the subscription chat plan (not managed Team), with a
  Vibe-scoped/absent key and a decodable budget whose PAYG flag is a
  literal boolean. When the month or a shorter window such as the week is
  >=100% spent and `allowPayg` is not enabled in `vibe-agent.json` (the
  default), turns refuse before dispatch; with it enabled they run and a
  once-per-period notice fires. A missing percentage lets the turn run with
  one warning. The account is read again after every answered turn, and the
  next prompt (a steered follow-up included) waits for that read. If it
  fails, the next prompt reads once more, and is refused with nothing sent
  if that fails too, so a Mistral billing outage blocks turns until the
  account can be read again. This applies with `allowPayg` enabled as well.
  When Vibe itself refuses for a spent allowance, Billing's own sentence is
  shown when Vibe forwards one, otherwise dashboard/reset guidance, and the
  session stays usable. A prompt refused before Vibe worked on it goes out
  again with the next message; one whose turn hit the limit partway through
  is recorded as delivered and is not sent again.
- **Elicitation is surface-gated (Phase 2).** When the host exposes
  `ctx.session.form`, Vibe's `ask_user_question` renders in OpenCode's own
  question dock (30-minute bound, password-format fields refused, URL
  elicitation refused). Hosts without the form domain simply never
  advertise the capability; everything else is unaffected. **Form
  transport (F13):** the preferred surface is the local service's HTTP
  form API over PID-verified loopback (`src/form-service.ts`, adapted
  from PVLPM/opencode-vibe-agent): its `form.created` events carry the
  location tag attached clients require, so forms render live in the
  embedded TUI / desktop-managed service (verified on OpenCode 2.5.1 and
  2.6.6).
  When no registered service matches this process (e.g. a plain
  `opencode serve` without `--service`), the bridge falls back to the
  plugin `ctx.session.form` surface. Before OpenCode 2.7.0 its events are
  untagged, so forms there render only on client open/hydration; from
  2.7.0 on they are tagged and render live (checked on 2.6.6, 2.6.7 and
  2.7.0). On every version the bridge cancels a form on this surface that
  stays unanswered for 120 s (`elicitationUnseenGraceMs`), resolving as
  cancelled so Vibe restates the question in chat.
  `elicitationTransport: "loopback" | "plugin"` selects the surface
  explicitly (default: loopback with plugin fallback).

## Trust boundary

The plugin adds no credential handling: it never reads Vibe credentials
(the facade's discovery and child-env allowlist apply). Two narrow,
documented exceptions: (1) model metadata (below); (2) the Phase 2
allowance gate (D2): `src/billing.ts` alone may call the read-only ACP
extension methods `_identity/read` and `_account/read` for minimum
necessary account/subscription/budget/PAYG metadata - the raw answers are
never logged, persisted or forwarded (only the derived balance is held in
memory), and `npm run audit:mandate` restricts those literals to that one
file across all scanned plugin sources. For (1): the catalogue cache and
the `[[models]]` fields of the managed-config cache/local `config.toml` are
read for context limits, vision flags and name/alias pairs only — no other
keys are parsed and nothing from those files is logged. Children advertise
no ACP client fs/terminal capability (Phase 0): Vibe uses its native tools,
so Vibe's own approval policy decides which operations ask, and OpenCode's
permission rules answer those; the standalone CLI keeps the jail-guarded client
handlers. The one other Vibe
home read is the VIBE_HOME `AGENTS.md` content compared (never logged)
when a forwarded system block matches it exactly, for the trust-gated
instruction dedup. `VIBE_HOME` applies to these reads and to every spawned
`vibe-acp` alike when it is absolute or starts with `~/`; a relative value is
ignored and `~/.vibe` is used. It spawns with an
argument array and `shell: false`, bounds concurrency, and reaps every
child on unload or call failure. The runtime is `>= 3.2.0` by default
because model/thinking selection over `session/set_config_option` and the
discovery shape were verified against the 3.2.x line; the placeholder model
is the degradation path for anything older. Security properties of the ACP
core and the provider plugin are in [../SECURITY.md](../SECURITY.md).

## Verification

From the repository root:

```sh
npm run setup
npm test
```

Or run the provider commands directly:

```sh
cd opencode-vibe-provider
npm ci
npm run build
npm run typecheck
npm test   # unit, fake-agent provider integration, real-server loading
```

The loading suite boots the installed OpenCode binary against the fake agent
(`--scenario model`) and proves provider `vibe-agent` plus both fake models
are published. No test sends a prompt to the real harness.

Last runs, all with the fake agent:

| Host | OpenCode | Full provider suite | When |
|---|---|---|---|
| WSL | 2.7.0 | 512 passed | 2027-01-01 |
| Windows | 2.7.0 | 500 passed, 12 skipped (POSIX-only tests) | 2027-01-01 |

The real Mistral Vibe 3.2.10 was checked by hand on 2027-01-01 with OpenCode
2.7.0. On both systems, interactive sessions remembered the conversation, created
a file, showed a question form, and continued after an undo that followed
`/compact` and after a restart. The permission prompt and the messages sent after
`/compact` were confirmed on WSL only, and cancelling a turn on Windows only. A
spent weekly allowance has been tested only with the fake agent.
