# AGENTS.md

Instructions for coding agents working in this repository. Read in this order:
`README.md`, `docs/architecture.md`, `docs/development.md`. For protocol work
also read `docs/acp-compatibility.md`; for failure paths,
`docs/troubleshooting.md`; for the security boundary, `SECURITY.md`; for the
OpenCode provider plugin, `docs/vibe-provider.md`.

## What this project is, and is not

Distribution is dual install: recommended npm plugin installation for users,
and a Git source checkout with `npm run setup` for development. Both
`vibe-acp-client` and `opencode-vibe-provider` are public packages; the
provider depends on `vibe-acp-client` by caret semver (`^0.5.12`) resolved from
the npm registry. Publishing is a job someone starts by hand, on GitHub
(`publish.yml`) or GitLab; no push or tag publishes. See
`docs/distribution.md`.

vibe-acp-client is a pure ACP v1 client for the official Mistral Vibe
harness (`vibe-acp`): a headless `--check` diagnostic CLI plus the shared
facade (`src/vibe/`) consumed by `opencode-vibe-provider/`. The standalone
Ink TUI and the former `delegate_to_mistral_vibe` plugin were removed on
2026-12-12; do not reintroduce a terminal UI or a delegate tool without an
explicit decision. Non-negotiable:

- Do not add an agent loop, tool implementations, model routing, prompt
  history storage, a session database or a plugin system.
- Do not call Mistral APIs, import `@mistralai/*`, or add any LLM/HTTP SDK.
- Do not read, copy, log or forward credentials: no `~/.vibe`, no `.env`, no
  keyring (`keytar`, `libsecret`, `secret-tool`), no API-key reads. Two
  exceptions. First (Phase 2, R12, D2 approved): `opencode-vibe-provider/src/billing.ts`
  may call the ACP extension methods `_identity/read` and `_account/read`
  solely for minimum necessary account, subscription, budget and PAYG
  metadata. Raw answers are never logged, persisted or forwarded - only the
  derived balance (usage shares, reset times, PAYG flag) is held, in memory.
  `scripts/audit-mandate.mjs` restricts those method names (and the budget
  field literals) to that one file in scanned sources. Second (OD-1, approved
  2026-12-31): the provider may read `model_catalog_cache.json`,
  `managed_config_cache.json` and `config.toml` in the Vibe home for model
  names, context sizes and image support, and compare its `AGENTS.md` with a
  forwarded instruction block. Nothing else in those files may be parsed,
  logged, stored or sent. `scripts/audit-mandate.mjs` lists the files that may
  locate the Vibe home and the names they may open;
  `opencode-vibe-provider/tests/integration/vibe-home-secrets.test.ts` checks
  that planted secrets do not leak.
- Do not add a network server (no `listen()`, no HTTP/WebSocket). Sole
  exception (Phase 3, R15): the host-tool bridge's local IPC endpoint
  (Unix socket / Windows named pipe under the temp directory, no TCP) in
  `opencode-vibe-provider/src/bridge.ts` + `bridge.mjs` only; ESLint and
  `audit:mandate` scope the `node:net`/`listen()` allowance to those files.
- Do not execute shell strings. Spawn with an argument array and
  `shell: false`; `exec*` is forbidden.

These rules are enforced by ESLint and `npm run audit:mandate`. Do not weaken
the rules, delete checks, or add `audit-mandate:allow` outside a decoy fixture
that proves the client never opens a path (with a justifying comment).

## Testing discipline

- Fake agent first. `tests/fake-agent/fake-agent.mjs` is the peer for every
  protocol path; all unit and integration tests use it. It has no network, no
  credentials and no model.
- Use the real `vibe-acp` only for `--check` (handshake only, non-billable) or
  an interactive session the user explicitly authorized. Never send a model
  prompt from a test, script or automation.
- Add a fake-agent scenario when you need a new protocol behavior, and assert
  with `FAKE_AGENT_LOG` / `FAKE_AGENT_EVENTS`.
- Every reverse request must get a result or an explicit JSON-RPC error; an
  unanswered request deadlocks the agent. Tests must prove it.
- Tests use temp directories, inject clocks/filesystems where possible, keep
  stdout clean and assert process cleanup (no orphans).
- Timeouts are 30 s (`vitest.config.ts`). Several suites are timing
  sensitive; re-run a failing file alone before treating it as a bug.

## Code rules

- TypeScript strict, ESM, `NodeNext`. Avoid `any`; narrow `unknown`.
- ASCII only in code, docs and output. No emoji or smart punctuation.
- Respect import direction: `core`/`logging` import nothing higher; `state`,
  `permissions` and `acp` never import `cli`; nothing reachable from the
  facade (`src/vibe/`) imports `cli` (enforced by
  `tests/unit/vibe-imports.test.ts`).
- Bound all buffers and histories (text, tool output, stderr, logs, permission
  history).
- Logs go through `src/logging` to the config-dir file, never stdout.
- Keep the ACP layer UI-independent and headless-testable.
- When an implemented contract changes, update `docs/architecture.md` (and
  `docs/acp-compatibility.md` for protocol behavior).

## Mistral Vibe from OpenCode (provider only)

The `delegate_to_mistral_vibe` tool, its `opencode-plugin/` package and the
Vibe Live Activity panel were removed on 2026-12-12. Interactive Vibe use
is the provider plugin:

- `opencode-vibe-provider/` registers provider `vibe-agent`: discovery at
  activation (session/new + set_config_option only, never a prompt), one
  persistent facade session per OpenCode session with incremental delivery
  and `/compact` mirroring of host checkpoints. Details and limits:
  `docs/vibe-provider.md`.
- Vibe's own builtin tools remain governed by Vibe's permission system (F2):
  the ACP path jail and session-workspace containment do not sandbox them.
  Never describe a provider session as sandboxed, and never auto-approve
  requests. OpenCode's permission rules decide provider requests; it prompts
  only where a rule says `ask`.
- The host-tools bridge (`opencode-vibe-provider/src/bridge.ts`) is off by
  default and file-only opt-in via `vibe-agent.json`; it is independent of
  the removed delegate tool and must keep working without it.
- Never send a model prompt from a test, script or automation. The headless
  checks are the provider's test suites (`npm test` in
  `opencode-vibe-provider/`, including real-server loading) and the root
  `--check` diagnostic. Live prompt verification is only through an
  interactive session the user explicitly authorized.

## File ownership and parallel work

- Work only on the files your task owns. In parallel waves, do not edit another
  task's files, even to "fix" them; report the issue instead.
- Prefer small, focused changes. Do not reformat unrelated code.

## Commands

```sh
npm ci
npm run build
npm run typecheck
npm run lint
npm run unit
npm run integration
npm run audit:mandate
```

`npm test` runs unit then integration. `npm run diagnostics` runs `--check`
against the real harness. `dist/cli/main.js` keeps its `#!/usr/bin/env node`
shebang, so `npm link` / `npm i -g .` work on POSIX; `node dist/cli/main.js`
and `node bin/vibe-acp-client.js` work everywhere.

Provider package (own `package.json`, own lockfile, Node >= 22.19.0):

```sh
cd opencode-vibe-provider
npm ci
npm run build
npm run typecheck
npm test                 # unit, fake-agent integration and loading suites
```

It resolves the root through `"vibe-acp-client": "^0.5.12"` from the npm
registry. For a source checkout, `scripts/setup-source.mjs` overlays a freshly
packed local root tarball over the provider's `node_modules/vibe-acp-client`
copy with `--no-save --ignore-scripts`, preserving the locked dependency
versions. If a stale tree still
contains a `file:..` symlink or old copy, remove the provider's `node_modules`
and re-run `npm ci` or `npm run setup` - see `docs/troubleshooting.md`. Build
the root first so the overlay includes the fresh `dist/`.

## Git

- One commit per task on `main`, conventional prefix (`feat:`, `fix:`,
  `test:`, `docs:`), describing behavior.
- Run the full gates before committing: build, typecheck, lint, unit,
  integration, audit:mandate.
- Keep `package-lock.json` committed. No new dependencies outside the
  allowlist in `scripts/audit-mandate.mjs` without an explicit decision.

## Known gaps (do not pretend they are done)

- Live real-harness turns are not part of CI (billable); they were run manually
  in December 2026 (`docs/qa/`).
- `session/resume`, `session/delete` and `set_session_mode` are not
  implemented. `session/fork` (capability-gated, `SessionManager.fork`)
  and generic `session/set_config_option` (`SessionManager.setConfigOption`,
  facade `setModel`/`setConfigOption`; the plugin uses model, thinking
  and agent-reset selection) are implemented.
- Protocol v1 only.
- The former delegate plugin (`delegate_to_mistral_vibe`) and Ink TUI were
  removed (2026-12-12); their historical QA records stay under `docs/qa/`.
  Live provider turns have run on both connections (Windows native and
  Debian WSL) after the junction fix; the version gate is any OpenCode v2
  major (V2 plugin API; v1 and v3+ are rejected).
- Windows/macOS code paths are unit-tested (including the win32 send-key and
  VT-capability paths with simulated `process.platform`/env) but were not
  exercised on those hosts in this repository; the legacy-conhost behavior is
  reproduced from the archived ink/flush analysis (tag
  `archive/process-docs-pre-v0.2.0`, file `20261124-windows-tui.md`), not from a
  captured Windows session.
