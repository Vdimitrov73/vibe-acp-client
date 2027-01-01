# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.12] - 2027-01-01

### Changed

- The provider now refuses a turn, with nothing sent, when the account cannot be
  read after the previous turn and a second read fails as well. Before, it kept
  using the last known figure, which could let turns draw on pay-as-you-go. A
  Mistral billing outage therefore blocks turns until the account can be read.
- `VIBE_HOME` now reaches `vibe-acp`. Before, the provider read model details
  from that directory while Vibe itself kept using `~/.vibe`. If you set it,
  sign in to Vibe there. A relative value is ignored.

### Removed

- The `containment` key in `vibe-agent.json`, which never had any effect. A file
  that still contains it keeps working, with an "unknown key" warning.

### Fixed

- The provider now honours the weekly Vibe allowance. It read only the monthly
  figure, so a turn could draw on pay-as-you-go with `allowPayg` off once the
  week was spent.
- A weekly refusal from Vibe can no longer lock the OpenCode session. Vibe's own
  message is shown and the next message continues the session.
- A prompt whose turn hit the allowance partway through is no longer sent again
  with the next message, which could have run the same work twice.
- The next prompt waits for the account read that follows each turn, and a
  steered follow-up after a host-tool call passes the allowance check too.
- A turn that runs while Vibe reports no usage percentage now shows one warning.
- One damaged row in `vibe-agent-sessions.json` no longer blocks every session.
  Only its own session is affected: it starts over from the OpenCode history, or
  stays refused when a prompt in it may already have run.
- A prompt that Vibe rejects as invalid (`-32602`) no longer leaves the session
  waiting for proof of delivery, which could lock it for good.
- A failed `/compact` after OpenCode compacts a conversation now shows one
  warning, and an aborted one runs again on the next turn. The allowance is
  checked again after compacting, before your message is sent.
- After OpenCode compacts a conversation, each later message is sent to Vibe on
  its own. Before, every turn sent all messages since the compaction again, and a
  restart could also repeat the `/compact`.
- Undoing or forking after a compaction now restarts the Vibe session from the
  OpenCode history. Before, it could cut the Vibe session at the wrong message.
- Cancelling a call that is still waiting for a free Vibe slot ends it at once.
- Temporary attachment files left by a crash are removed after an hour, and the
  model catalogue cache is now readable only by its owner.

### Documentation

- Updating the provider now uses `opencode plugin update`, which needs no restart,
  instead of deleting OpenCode's plugin cache. The npm README has its own update
  section, and troubleshooting covers `Plugin is not configured`, restarting a
  service that systemd runs, and the corrected path for checking cached versions.
- To allow longer silent turns, set `promptIdleTimeoutMs` as a provider option or
  in `vibe-agent.json`. Troubleshooting wrongly named the client `config.json`,
  where the key has no effect.
- The docs wrongly said that every Vibe permission request shows a prompt.
  OpenCode's permission rules decide, and by default they allow most actions
  without asking. Troubleshooting now explains when no prompt appears and which
  rules to add if you want one.
- The tested versions, the ACP compatibility matrix, the architecture document
  and the live-check notes now describe the current code.

## [0.5.11] - 2026-12-31

### Changed

- Model discovery reads every model's default thinking level from the discovery
  session instead of starting one extra `vibe-acp` child per model, so an
  uncached discovery normally costs one cold start instead of one plus the
  number of models. A model whose switch that session does not confirm, or that
  displays no usable default, still gets a fresh child of its own.

### Documentation

- Troubleshooting entry for OpenCode 2.7.0's `No plugins were active ... after
  5s` message on a first run.
- The notes on question forms that do not appear live now apply only to
  OpenCode versions before 2.7.0, which renders plugin-created forms live.

## [0.5.10] - 2026-12-27

### Added

- Opt-in monotonic performance instrumentation in `opencode-vibe-provider`
  controlled by `VIBE_ACP_PERF_TRACE` (disabled by default; supports
  in-memory ring mode via `1`/`true`/`memory` or sanitized JSONL output to an
  absolute path) recording plugin setup, spare lifecycle, and per-turn timing
  stages without logging prompts, tokens, paths, or account data.

### Changed

- `SessionRegistry.openEntry()` now coalesces with an in-flight matching-cwd
  warming spare and atomically claims it (`adopted_prewarm`) instead of
  cold-spawning a competing duplicate child, while preserving prompt caller
  abort handling, single-winner concurrency, failure fallback, and immediate
  bypass for mismatched working directories.

### Fixed

- `SessionRegistry.noteProfileSwitch()` now preserves confirmed `modelId`,
  `thinking`, and `checkedModel` state when an incoming `config_option_update`
  notification strictly matches the live session's already-confirmed selection
  (or exact pending thinking target, verified against the RPC response) and
  active config options, while retaining full invalidation on any model,
  thinking, agent, or mode/profile drift, missing or ambiguous payload,
  duplicate or conflicting option IDs/categories, or rejected/aborted write.

## [0.5.9] - 2026-12-26

### Security

- **Breaking:** `binary`, `args` and `bridgeBinary` are now user-global
  `vibe-agent.json` settings (`FILE_ONLY_KEYS`), no longer shared with plugin
  options. Passed as plugin options in `opencode.json` they are refused with a
  warning, so a project config can no longer choose what gets executed. To
  upgrade, move these keys to `vibe-agent.json` in the global OpenCode config
  directory.
- On POSIX, the host-tools bridge socket is created inside a new owner-only
  (`0700`) per-instance temp directory, which is removed when the bridge stops
  or fails to listen.
- A bridge frame that is not a JSON object, or an error while handling one, now
  drops that connection with a warning naming only the error type, instead of
  being skipped or escaping into the host process.
- Bridge token checks compare UTF-8 byte lengths, so a crafted token can no
  longer make the constant-time comparison throw.

### Changed

- Combining `--check` with `--refresh-catalog` is now a usage error (exit 2).
- Documentation links in the provider README are now absolute GitHub URLs, so
  they resolve from the npm package page.

### Fixed

- A session store that exists but cannot be read now fails the turn with
  nothing sent (after a brief retry) instead of reading as empty and being
  overwritten, and no longer lets the attachment sweep run against it.
- Each process saves only the session rows it changed, so processes sharing
  `vibe-agent-sessions.json` keep each other's sessions.
- The 50-row session cap keeps the newest rows, protecting in-flight and then
  stale ones.
- After a parked tool call, follow-up messages are located by position, so a
  repeated reply such as "yes" is no longer dropped. Their images are now
  forwarded, and an exhausted allowance is reported with the usual error.
- Restart recovery no longer accepts an empty message as proof that a turn was
  delivered.
- A turn still in flight at shutdown keeps its marker so the next start verifies
  it, and nothing is dispatched once the session registry is disposed.
- Permission requests still reach the user while a call is parked and through
  the resumed turn; requests from an abandoned parked turn are denied.
- The server and TUI plugins derive the same catalog cache key from the
  resolved `vibe-acp` executable.
- Discovery children honor `startupTimeoutMs`, are reaped with the provider's
  other children, and are killed on unload without caching a partial result.
- Models advertise image input only when the runtime accepts images and the
  model is not marked text-only.
- `--check` is bounded by the configured `startupTimeoutMs` (default 45 s)
  instead of a fixed 45 s.

### Known limitations

- Two processes driving the same session are still last-writer-wins, because
  session rows are loaded once per process.

## [0.5.8] - 2026-12-26

### Security

- Bridged host-tool call ids now include random bytes to avoid collisions
  across sessions and generations, and each bridge open carries a fresh nonce
  in its descriptor arguments.

### Fixed

- A second bridged host-tool call in the same logical turn (including after a
  parked call resumes) is refused with an `isError` result instead of parking
  against a closed stream.
- A pre-dispatch abort after the inflight marker is persisted clears the
  marker and keeps the session usable rather than leaving it unverified.
- A `ConfigOptionRejectedError` while resetting a pinned agent or selecting a
  model restarts once with a fresh seeded Vibe session and a warning notice
  instead of failing the turn.
- Steered follow-up prompts after a parked continuation persist a fresh
  `InflightRecord` before dispatch, clear it on settlement, and keep it on
  unknown failure.
- Already-delivered background wake ids are dropped with a warning while the
  rest of the turn proceeds, instead of refusing the whole request.
- Revert and same-session fork operations are serialized with the session
  queue; `session.revert.cleared` drops the staged cut and forces a fresh
  seed; compaction will not stage catch-up history while a fork or revert cut
  is pending.

### Known limitations

- Sharing one `vibe-agent-sessions.json` across multiple concurrent OpenCode
  processes (for example the Desktop app plus `opencode serve`) is not yet
  coordinated and is tracked for `0.5.9`.

## [0.5.7] - 2026-12-23

### Security

- Provider notices are now redacted before they reach stderr, the log file or
  RPC. The log file and session store are written owner-only (`0600`) on POSIX.

### Fixed

- A failing `dispose()` during plugin unload no longer skips session teardown.
- `--refresh-catalog` reports a failed removal and exits 1.

## [0.5.6] - 2026-12-21

### Fixed

- Restored Mistral Vibe 3.2.7 permission prompts: sparse
  `session/request_permission` requests are enriched from earlier `tool_call`
  updates, advertised `mcp_opencode_host.<tool>` gate asks are allowed, and
  subagent delegation routes through OpenCode host subagents when configured
  (with Vibe's internal subagents disabled in that mode). Credit to
  `@rorotheworld` for Issue #1 / PR #2.
- Permission hardening: fail-closed rejection of conflicting path/URL aliases,
  bounded per-session cache cleanup with consumed entries, a 64 KiB `rawInput`
  cap and cloned storage, real-path symlink and Windows 8.3 containment
  checks, and versioned/scoped TUI package-spec matching.
- Test harness improvements: OS-assigned `--port 0` allocation in real-host
  serve tests (with actual-port parsing and explicit-port retry) and a fast
  `init-hang` path in `fake-agent.mjs`.

## [0.5.5] - 2026-12-21

### Fixed

- TUI entrypoint compatibility with OpenCode 2.6.x: when the host passes an
  empty `ctx.options` to a TUI plugin (upstream OpenCode `#63806`), resolve the
  provider's effective plugin options through the client config API and merge
  them with `vibe-agent.json` settings so discovery uses the configured
  `vibe-acp` binary and arguments. TUI `setup()` now returns without waiting
  for `vibe-acp` discovery, so slow or failing discovery cannot delay initial
  TUI paint; late results are ignored after cleanup.
- Windows real-host test harness: resolve `.ps1`/`.cmd`/extensionless npm
  shims to the native `opencode.exe`, skip POSIX `script`/`timeout` pty tests
  on `win32`, isolate `HOME`/`USERPROFILE` (and Windows AppData paths) per
  test workspace, strip ambient OpenCode session variables, attach spawn error
  handlers, and include concise serve-log tails on boot retries.

### Verified

- Verified on OpenCode `2.6.6` and Mistral Vibe `3.2.7`: WSL full provider
  suite `310/310`, Windows `303/303` non-PTY (POSIX pty tests skipped on
  `win32`).

## [0.5.4] - 2026-12-18

### Added

- Per-turn reuse/rebuild diagnostics for persistent Vibe sessions: one
  fixed-vocabulary reason and outcome per settled logical turn, a bounded
  in-memory ring exposed through `rpc.opencode-vibe-provider.turns` and the
  optional `turn` event, an opt-in `VIBE_ACP_DEBUG=<absolute-path>` JSONL
  trace (fixed fields only, 1 MiB cap, fail-open) that never fails a model
  turn on I/O failure, the `./trace` export, and the standalone
  `vibe-provider-trace <trace-file>` status command. Records contain no
  prompts, paths, session ids, model/config values, environment values, or
  error text. Parked turns and steer follow-ups share one record;
  torn/malformed lines are skipped by the summarizer.

### Fixed

- Thinking selection now resolves against the live session's advertised levels
  and clamps an unsupported level upward first, then downward, with a visible
  warning. An unset variant pins the live default when known, explicit `off`
  maps to no thinking option when unadvertised, and a rejection of the
  advertised thinking option/value is recorded once per session/model so the
  prompt proceeds once without replay while unrelated config rejections still
  fail. Model switches, new sessions, `session/load`, fork, and revert reset
  the cached thinking and pin state; published `thinking`/`thinkingByModel`
  defaults use the same clamp policy; the ephemeral `language-model.ts` path
  applies the same clamping and single fallback behavior.
- An agent rejection of `session/set_config_option` now surfaces as
  `ConfigOptionRejectedError` (`configId` and requested value only, no raw
  agent text), distinct from local validation, auth, protocol, and transport
  failures.
- Vibe may persist model/thinking preferences in shared user configuration.
  This release does not isolate those preferences or eliminate cross-session
  write races; after fallback the requested and effective thinking levels may
  differ, and no effective level is assumed without agent-state confirmation.

## [0.5.3] - 2026-12-18

### Changed

- Provider model catalogue loading is now stale-while-revalidate: a valid cached `vibe-agent-catalog.json` is returned immediately when its TTL has expired or its binary/`config.toml` fingerprint changed, while a non-blocking background probe refreshes the cache file atomically. Synchronous discovery remains only for a missing/malformed cache (first run) and explicit `--refresh-catalog` / `VIBE_REFRESH_CATALOG=1` requests.
- Concurrent background catalogue refreshes are deduplicated per cache path in-process, and cache files updated within the last few seconds suppress redundant background probes so multiple project directories starting together do not stampede `vibe-acp`.

## [0.5.2] - 2026-12-17

### Changed

- Raised the default `startupTimeoutMs` to 45 s (45000 ms) across the facade, ACP client initialize handshake, `--check`, and provider settings so Windows cold starts (~20-25 s for `vibe-acp.exe`) no longer produce false timeouts. It remains configurable per config, plugin option, or `vibe-agent.json`.
- Stabilized and consolidated the test suites: deterministic N7 refusal-then-EOF ordering, injectable elicitation poll and store retry timing seams, scaled-down timeout scenarios, event-driven waits, and removal of duplicate/historical tests without weakening security, persistence, timeout, fork/revert, catalog, or Windows discovery coverage.

## [0.5.0] - 2026-12-17

### Added

- Model catalogue cache fingerprinting by schema version, resolved `vibe-acp` path/mtime, and Vibe `config.toml` path/mtime, with explicit refresh via `vibe-acp-client --refresh-catalog` or `VIBE_REFRESH_CATALOG=1`.
- Windows `uv` tool discovery candidates under `APPDATA` and `LOCALAPPDATA` (`uv/tools/mistral-vibe/Scripts`).
- Hermes-ready `vibe-acp-client/vibe` facade: ACP `clientInfo.version` reports the real package version and core error messages are provider-neutral.

### Fixed

- `startupTimeoutMs` now bounds the full spawn plus ACP `initialize` handshake end-to-end, killing the hung child tree and surfacing a clear timeout error.
- `continueParked` now tracks and releases inflight state, session locks, and concurrency slots on success, rejection, and abort.
- Fork/revert cuts (`pendingForkCut` / `pendingRevertCut`) and `ensureJournalIds` journal IDs persist atomically across reload/restart.

## [0.4.2] - 2026-12-17

### Fixed

- Restrict host `permission.asked` rejection to outstanding parked bridge calls, verifying the session id, so unrelated OpenCode permission prompts are left alone.
- Preserve the provider lockfile's locked dependency versions during `npm run setup` and CI local-tarball overlays, add `--ignore-scripts` consistently, skip provider publishing when the version already exists on npm, and ignore the GitLab Windows `.node22/` cache directory.
- Make `hostTools` file-only in `vibe-agent.json` and refuse it in plugin options, matching the documented security boundary.
- Harden the session store by creating its parent directory, bounding the serialized file to the load limit, and rejecting malformed nested `deliveredImages` rows.
- Abort the stream immediately when `doStream()` receives an already-aborted signal, avoiding a child spawn.
- Re-hash existing same-length attachments in `put()` and atomically repair corrupted payloads.
- Update stale `0.3.0` documentation references to the current release and fail CI when documented version pins drift.

## [0.4.1] - 2026-12-17

### Changed

- Publish both packages through GitLab CI Trusted Publishing (`publish-npm`), with the root package published before the provider.
- Install the provider against the freshly packed local facade during pre-publish verification so a new facade version can be verified before it is published on npmjs.org.

### Fixed

- Run the packed-package smoke after the root package is available on npmjs.org, avoiding a pre-publish 404 on the new facade tarball.

## [0.4.0] - 2026-12-16

### Added

- Global `vibe-agent.json` config isolation (`allowPayg`, `thinking`, `thinkingByModel`) and `allowPayg: false` subscription allowance guard.
- Bundled `vibe-agent-host-tools` skill (`skills/vibe-agent-host-tools/SKILL.md`) registered with OpenCode on activation.
- `prestart` warm spare `vibe-acp` process and `idleTimeout` child retirement with transparent `session/load` reopen.
- Lightweight pure-Node `./tui` entrypoint for startup health and server-relayed warning toasts.

## [0.3.1] - 2026-12-16

### Documentation

- Refresh published npm README documentation for `vibe-acp-client` and `opencode-vibe-provider`.

## [0.3.0] - 2026-12-16

The first v0.3.0 release under the `vibe-acp-client` package name, with both
packages public on npm and dual npm/Git installation documentation.

### Changed

- Full project and package rename to `vibe-acp-client` (root package name,
  CLI bin, config/state directory, environment variables
  `VIBE_ACP_CLIENT_CONFIG_DIR` and `VIBE_ACP_CLIENT_VIBE_ACP`, facade import
  `vibe-acp-client/vibe`, and provider router symbol) with no legacy aliases.
- Root `package.json` is public (`"private"` removed), version `0.3.0`,
  exposes the single `vibe-acp-client` bin, and carries GitLab repository,
  homepage and issue URLs. The former bin launcher was removed and replaced
  by `bin/vibe-acp-client.js`.
- Provider manifest version stays in lockstep at `0.3.0`; the provider is
  public (`"private"` removed), depends on `"vibe-acp-client": "^0.3.0"` from
  the npm registry, and carries matching GitLab publication metadata.
- Provider `opencode-vibe-provider/.npmrc` was removed and
  `opencode-vibe-provider/package-lock.json` was regenerated cleanly under
  Node 24.15.0 and npm 12.0.2 with `vibe-acp-client@0.3.0` resolved from
  `https://registry.npmjs.org`.
- Root `package-lock.json` regenerated cleanly with Node 24.15.0 and npm
  12.0.2; both lockfiles retain the five-record version agreement.
- CI tarball checks verify the single root bin and reject unexpected bin
  entries, and smoke tests install each tarball with `--omit=dev
  --ignore-scripts`: the root CLI runs `--check` against the fake agent and the
  provider pulls `vibe-acp-client@0.3.0` from npm and imports cleanly.

### Added

- `scripts/setup-source.mjs` (`npm run setup`): cross-platform Node-only setup
  that runs root and provider installs/builds and overlays a freshly packed
  local root tarball over the provider's registry `vibe-acp-client` copy.
- `scripts/check-release-versions.mjs` checks package identities, public
  state, the provider's caret semver dependency on `vibe-acp-client`, the
  registry-resolved provider lock facade tarball, and rejects unexpected facade
  entries in the provider lockfile.
- `scripts/audit-mandate.mjs` validates root/provider names, public state,
  single allowed bin, packaged `LICENSE`/`NOTICE`, and the provider facade
  caret semver dependency.
- Root and provider READMEs document the recommended npm install alongside the
  developer Git source checkout, prerequisites, Windows/WSL notes, verify
  steps and uninstall steps. Provider `files` includes `README.md`, `LICENSE`
  and `NOTICE`.

## [0.2.0] - 2026-12-16

The source release that makes versions verifiable: both packages and both
lockfiles move to 0.2.0 together and CI now proves they agree.

### Added

- Release version gate (C4): `scripts/check-release-versions.mjs`, run as
  `npm run check:versions` and in both CI verify jobs right after the root
  install. It compares the root and provider `package.json` versions, the root
  lockfile root entry, the provider lockfile root entry, and the provider
  lockfile's record of the local `file:..` facade; a release tag
  (`CI_COMMIT_TAG` or argv, `^v\d+\.\d+\.\d+$`) must also equal
  `v<version>`. Any disagreement prints the five recorded values and exits 1.

### Changed

- One Node.js floor for both packages (C3): `engines.node` is `>=22.19.0`,
  verified with 22.24.0 / npm 10.8.2, so a single runtime satisfies the root
  CLI and the provider's OpenCode host SDK. Each CI job now provisions one
  Node 22.24.0 runtime; the Linux Node 22 download block, the `.node22` cache
  and the second `actions/setup-node` step are gone.
- `opencode-vibe-provider/.npmrc` commits `install-links=true`, so a plain
  `npm ci` installs the `file:..` facade as a package copy instead of a
  symlink, and every `--install-links=true` command-line occurrence is gone
  from the setup script, the CI files and the docs (C2). A tree installed
  before this change, or with links enabled, can still hold a symlink that
  Windows cannot follow; see `docs/troubleshooting.md`.

### Docs

- `SECURITY.md` records the B1 advisory reachability verdict: the 16
  `npm audit --omit=dev` findings in the provider are confirmed unreachable,
  because no module the provider executes imports any of the flagged
  packages. No dependency, lockfile or source change was made for it (B1).
- README restructured around the `vibe-agent` provider as the primary
  product, with the standalone binary as the `--check` diagnostic: unified
  requirements, one `npm run setup` block, one plugin-registration snippet and
  a platform support table (H, D3).
- Pre-0.2.0 plan, review, debug and archive records are out of the tree and
  preserved by the `archive/process-docs-pre-v0.2.0` tag, which retained docs
  cite as provenance (F).

## [0.1.1] - 2026-12-12

### Fixed

- Long streaming turns were cut by the fixed 120 s request timeout even
  while `vibe-acp` was actively emitting updates (F12). `session/prompt`
  now runs under a configurable inactivity window (`promptIdleTimeoutMs`,
  default 300 s) that resets on that session's updates and reverse
  requests; ordinary control requests keep the fixed timeout. On expiry
  the client sends `session/cancel`, closes the turn, and rejects with
  `PromptIdleTimeoutError`; late responses are ignored. See
  `docs/qa/final-qa-report.md` (F12) and `docs/troubleshooting.md`.

## [0.1.0] - 2026-12-12

First public release.

### Added

- Shared, headless ACP v1 facade (`src/vibe/`, exported as
  `vibe-acp-client/vibe`): process discovery/spawn with a bounded
  shutdown ladder, session lifecycle, permission queue, file-only redacted
  logging, and a pure state reducer. No agent loop, no tool implementations,
  no direct Mistral API calls, no credential access.
- Diagnostic CLI (`vibe-acp-client --check`): discovers `vibe-acp`,
  completes the ACP `initialize` handshake, prints protocol/agent/capability
  info, and shuts down. Never sends a prompt and never authenticates.
- OpenCode provider plugin (`opencode-vibe-provider/`, provider id
  `vibe-agent`, OpenCode v2 plugin API): every model `vibe-acp` advertises
  becomes a selectable OpenCode model with thinking levels as variants;
  persistent per-OpenCode-session Vibe sessions with incremental delivery,
  host compaction mirroring (`/compact`), idle retirement and resume,
  reasoning/tool/plan streaming, usage and spend tracking, a catalogue
  cache, a permission bridge through OpenCode's prompt, and elicitation via
  host forms.
- Optional host-tools bridge (R15): exposes selected OpenCode tools to Vibe
  over a local IPC socket (Unix socket / Windows named pipe under the temp
  directory, no TCP). Disabled by default; individual tools are enabled
  only via the file-only `vibe-agent.json` setting.
- Fake-agent-first test discipline: deterministic ACP peer under
  `tests/fake-agent/`, root unit/integration suites, and provider suites
  including real-server loading. No test sends a live model prompt.
- Security enforcement: ESLint mandate rules and `npm run audit:mandate`
  (dependency allowlist, no Mistral SDK/API hosts, no credential stores, no
  shell-string execution, no network servers outside the bridge files).

### Verified

- `--check` against `vibe-acp` 3.2.x on Linux/WSL (non-billable handshake).
- Live provider turns on Windows and WSL in December 2026; evidence in
  `docs/qa/` (historical record).
- Linux/WSL is the verified platform. Windows provider operation was
  live-verified, but native Windows paths remain best-effort; macOS paths
  are unit-tested only. See `docs/troubleshooting.md`.

### Known limitations

- ACP protocol v1 only.
- Vibe's own builtin tools are not sandboxed by this client or the provider
  (finding F2 in `SECURITY.md`); approvals go through Vibe's permission
  system surfaced in OpenCode. Never treat a provider session as sandboxed.
- No code signing, reproducible-build attestation, or update channel yet.
- No independent security audit has been performed.
