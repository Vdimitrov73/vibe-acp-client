# Development

How to build, test and change vibe-acp-client.

## Setup

Requirements: Node.js >= 22.19.0 for the root CLI/facade and
`opencode-vibe-provider/` (verified 22.24.0), and npm (verified 9.2.0, 10.8.2,
11.21.3 and 12.0.2; the v0.5.11 root lockfile is generated with Node 24.15.0
and npm 12.0.2). Bun is not required and not supported as the runtime. The real
Vibe harness is not needed for development or tests.

```sh
npm run setup     # root + provider: npm ci, build (local root tarball overlay)
npm run typecheck
npm run lint
npm run unit
npm run integration
npm run audit:mandate
```

`npm run setup` runs `scripts/setup-source.mjs`: `npm ci` and `npm run build`
at the root, pack the freshly built root tarball, then `npm ci` and
`npm run build` in `opencode-vibe-provider/`. The provider lock resolves
`vibe-acp-client@^0.5.11` from the npm registry; after `npm ci`, setup installs
the local root tarball over the provider's `node_modules/vibe-acp-client` with
`--no-save --ignore-scripts`, leaving both committed manifests and lockfiles
untouched while preserving the locked dependency versions. Build the root first
so the overlay contains the latest `dist/`.

`npm install` works too when you intend to update a lockfile.

## Scripts

| Script | Command | Purpose |
|---|---|---|
| `npm run build` | `tsc -p tsconfig.build.json` | emit `dist/` (declarations + source maps) |
| `npm run typecheck` | `tsc --noEmit` | strict type check of `src/` and `tests/` |
| `npm run lint` | `eslint .` | flat config + mandate rules |
| `npm run unit` | `vitest run tests/unit` | headless unit tests |
| `npm run integration` | `vitest run tests/integration` | flows against the fake agent |
| `npm test` | `npm run unit && npm run integration` | both, sequentially |
| `npm run diagnostics` | `node dist/cli/main.js --check` | real harness diagnostic (needs vibe-acp) |
| `npm run audit:mandate` | `node scripts/audit-mandate.mjs` | source scan + manifest/allowlist/ESM/engines/identity audit for both packages |
| `npm run check:versions` | `node scripts/check-release-versions.mjs` | five-record version gate, package identities, registry-resolved provider dependency and stale doc version pins |
| `npm run setup` | `node scripts/setup-source.mjs` | install and build root then provider, with local root tarball overlay |
| `npm run dev` | `npm run build && node dist/cli/main.js --check` | build and run the diagnostic entry |
| `npm run clean` | `rm -rf dist` | remove build output |

The standalone binary is diagnostic-only; the interactive UI was removed and
interactive sessions belong to the provider plugin. `npm run dev` always runs
`--check`. Pass extra arguments after `--`, e.g.
`npm run dev -- --vibe-acp <path>`.

`node scripts/smoke-packed.mjs` is the packed-package smoke test: it packs both
packages, installs the root tarball in a clean temp directory with
`--omit=dev --ignore-scripts` and checks `--check` against the fake agent, then
installs the provider tarball in another clean temp directory, verifies it pulls
`vibe-acp-client@0.5.11` from the npm registry and imports cleanly. See
[docs/distribution.md](distribution.md).

## Project layout

```
src/core/         shared types and pure helpers (no I/O, no higher-layer imports)
src/vibe/         shared facade over the modules below (vibe-acp-client/vibe)
opencode-vibe-provider/  OpenCode vibe-agent plugin (separate package + lockfile)
src/process/      discovery, spawn, stderr capture, shutdown, tree kill
src/acp/          SDK client, reverse-request registry, fs, terminal, path jail
src/session/      session lifecycle, prompt, cancel, gated load/list/close
src/state/        pure reducer, segment caps, state store
src/permissions/  ask-first queue, policy, timeout
src/config/       platform paths, strict schema, config.json load/save
src/logging/      file-only logger and redactor
src/cli/          argv parsing, --check diagnostic, entry point
tests/unit/       one file per module
tests/integration/ end-to-end flows through the fake agent
tests/fake-agent/ deterministic ACP v1 agent (see its README)
```

The full design and module contracts are in `docs/architecture.md`.

## Fake-agent-first workflow

Every development step runs against `tests/fake-agent/fake-agent.mjs` before
any real harness is touched. It is plain ESM JavaScript, needs no build, has no
network or credentials and is deterministic. Scenario selection is argv-only.

```sh
node tests/fake-agent/fake-agent.mjs --scenario stream
node tests/fake-agent/fake-agent.mjs --scenario permission --scenario log-requests
```

Useful scenarios: `stream`, `permission`, `fs`, `fs-escape`, `terminal`,
`cancel`, `error`, `crash`, `unknown-update`, `no-caps`, `auth-required`,
`log-requests`. See `tests/fake-agent/README.md` for exact behavior.

Logging and assertions:

| Variable | Effect |
|---|---|
| `FAKE_AGENT_LOG` | append every dispatched request/notification as JSONL: `{"kind":"recv","method":"...","id":...}` |
| `FAKE_AGENT_LOG_RESET` | `1` truncates the log at startup |
| `FAKE_AGENT_EVENTS` | JSONL behaviour events: session_new/close/cancel, permission_outcome, fs_read_ok/error, fs_write_ok/error, terminal_created/exit/killed, unknown_notification |
| `FAKE_AGENT_FS_PATHS` | extra absolute paths for the `fs-escape` scenario (symlink tests) |

Run the diagnostic against the fake agent without touching the real harness:

```sh
node dist/cli/main.js --check --vibe-acp tests/fake-agent/fake-agent.mjs
```

Note: the client gives the child an allowlisted environment, so
`FAKE_AGENT_LOG` / `FAKE_AGENT_EVENTS` exported in your shell are not forwarded
to the agent through `--check`. Direct fake-agent runs inherit them normally;
integration tests pass them explicitly through the spawn options
(`tests/integration/helpers/`).

The real harness is used only for `--check` or an interactive session the user
explicitly authorized. Never send a model prompt in tests or automation.

## Writing tests

- Unit tests live in `tests/unit/*.test.ts` and import modules directly.
  Inject dependencies (clock, filesystem, process manager, fetch-free) instead
  of using the network. Use temp directories and delete them in `afterEach`.
- Integration tests live in `tests/integration/*.test.ts`. They spawn the fake
  agent with `stdio: ["pipe","pipe","pipe"]`, set `FAKE_AGENT_LOG` /
  `FAKE_AGENT_EVENTS` to temp files, and assert protocol behavior plus process
  cleanup. Reuse the helpers in `tests/integration/helpers/`.
- Add a fake-agent scenario when a new protocol path needs a peer. Scenarios
  are selected by `--scenario`; request logging is additive.
- Timeouts are 30 s (`vitest.config.ts`). Keep tests independent; the suites run
  sequentially via `npm test`.
- Assert no orphan: after a flow, the agent process must exit; the `crash`
  scenario and the client-crash test cover the negative path.
- Keep stdout free of debug output. Diagnostics go to the log file or stderr;
  the ACP channel is protocol only.

## Coding rules

- TypeScript strict mode, ESM (`NodeNext`), no CommonJS. Avoid `any`; the
  recommended `@typescript-eslint` rules flag it. Use `unknown` plus narrowing.
- ASCII only in source, docs and test output. No emoji or smart punctuation.
- Spawn with argument arrays and `shell: false`. `exec`, `execSync`,
  `execFile`, `execFileSync` and shell strings are forbidden.
- No network modules (`http`, `https`, `net`), no `listen()`, no direct Mistral
  API, no `@mistralai/*` imports, no API-key reads, no keyring or `~/.vibe`
  access beyond the provider reads listed in `scripts/audit-mandate.mjs`.
  `npm run audit:mandate` and ESLint enforce this.
- Never write log/human text to stdout (the CLI's own `--help`/`--version`/
  `--check` reports are the only stdout writes); logs go to the file logger.
- Respect import direction: `core` and `logging` import nothing higher;
  `state`, `permissions` and `acp` never import `cli`; nothing reachable
  from `src/vibe/` imports `cli` (enforced by `tests/unit/vibe-imports.test.ts`).
- Every reverse request gets an answer: a result or an explicit JSON-RPC error.
- Bound everything: output buffers, text segments, stderr tail, log size,
  pending permission history.
- Update `docs/architecture.md` when an implemented contract changes.

## Git workflow

- One commit per task on `main`, conventional prefix (`feat:`, `fix:`,
  `test:`, `docs:`), message describes the behavior, not the file list.
- Before committing run the gates: `npm run build && npm run typecheck &&
  npm run lint && npm run unit && npm run integration && npm run
  audit:mandate`.
- Keep `package-lock.json` committed. Do not add dependencies outside the
  allowlist in `scripts/audit-mandate.mjs`.
- Docs-only changes still run `npm run lint` (Markdown is not linted, but the
  tree must stay clean) and `npm run audit:mandate` (it scans `.md` files under
  `src/`, `tests/`, `scripts/` and `bin/`).

## Known local caveats

- The suite is timing-sensitive; integration flows spawn real subprocesses
  and can time out under load. Re-run a failing file alone before
  investigating; a reproducible failure is a real bug.
- The provider resolves `vibe-acp-client@^0.5.11` from the npm registry. For a
  source checkout, `npm run setup` overlays the freshly packed local root
  tarball over the provider's `node_modules/vibe-acp-client` copy. If a stale
  tree contains a symlink or old copy, remove the provider's `node_modules` and
  re-run setup or `npm ci` (see `docs/troubleshooting.md`, "Windows notes").
- `dist/cli/main.js` keeps the `#!/usr/bin/env node` line from
  `src/cli/main.ts` (restored in `1faafea`), so `npm link` / `npm i -g .` work
  on POSIX after `npm run build`. Without a global install use
  `node dist/cli/main.js` or `node bin/vibe-acp-client.js`.
- No automated test sends a live model prompt. Live provider turns are
  manual, user-authorized only; evidence lives in `docs/qa/`.
- Provider real-host suites (`loading`, `form-visibility`, `elicitation-e2e`)
  need `OPENCODE_TEST_BIN` or an `opencode` binary on `PATH`; they skip
  otherwise. CI leaves them opt-in because `@opencode/cli` is a 274 MB
  platform-specific package with pty requirements, not a repository
  dependency.

## Dependency audits

`npm audit --omit=dev` at the root is clean after the `zod` upgrade to
`4.6.7` (the SDK peer range allows it and the root schema tests pass). The
provider runtime audit still reports the high `tar` advisory inherited through
`@opencode/plugin -> @opencode/util -> pacote/node-gyp` and moderate advisories
in the same npm tooling chain. Provider code does not invoke `tar`, `pacote`,
or `@npmcli/arborist`; pacote pins `tar@^7.4.3` and latest node-gyp requires a
newer Node floor, so no compatible non-override upgrade is available. Revisit
when `@opencode/util` updates its pinned tooling; do not force an override
without verifying compatibility.
