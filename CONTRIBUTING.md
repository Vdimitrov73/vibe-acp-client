# Contributing

Thanks for your interest. This repository contains three components: the
shared ACP core/facade (`src/`), the diagnostic CLI (`src/cli/`), and the
OpenCode provider plugin (`opencode-vibe-provider/`). Please read
`SECURITY.md` before changing anything security-adjacent; the rules there
are enforced by ESLint and `npm run audit:mandate`, not by convention.

## Setup

Requirements: Node.js >= 22.19.0 for the root CLI/facade and
`opencode-vibe-provider/` (verified 22.24.0), and npm. The real Vibe harness is
**not** needed for development or tests.

```sh
npm run setup
# or individually:
npm ci && npm run build
cd opencode-vibe-provider && npm ci && npm run build
```

The provider depends on the published `vibe-acp-client@^0.5.11` package from
the npm registry. For a source checkout, `npm run setup` packs the freshly
built local root tarball and installs it over the provider's
`node_modules/vibe-acp-client` copy with `--no-save --ignore-scripts`, so the
checkout tests its own root build without changing the committed manifest or
lockfile while preserving the locked dependency versions. Build the root first.

## Before opening a pull request

Run every gate for both packages:

```sh
# root
npm run build && npm run typecheck && npm run lint
npm run unit && npm run integration && npm run audit:mandate

# provider
cd opencode-vibe-provider && npm test
```

## Rules that matter

- **Fake agent first.** All tests run against `tests/fake-agent/` (no
  network, no credentials, no model). Never send a model prompt from a test,
  script, or automation. The real `vibe-acp` is used only for `--check` or
  an explicitly authorized interactive session.
- **Security mandates stay.** No agent loop, no tool implementations, no
  direct Mistral API calls, no `@mistralai/*` imports, no credential reads
  (`~/.vibe`, `.env`, keyrings), no network server, no shell strings
  (spawn with an argument array, `shell: false`). The only exceptions are
  the documented ones in `SECURITY.md` (billing metadata reads in
  `opencode-vibe-provider/src/billing.ts`; the provider's model metadata and
  `AGENTS.md` reads in the Vibe home; the local-IPC host-tools bridge,
  off by default and file-only opt-in).
- **No new dependencies** outside the allowlist in
  `scripts/audit-mandate.mjs` without discussion. Keep both lockfiles
  committed.
- **Bounded everything**: buffers, histories, logs, and timeouts get caps.
- **Docs follow contracts**: when an implemented contract changes, update
  `docs/architecture.md` (and `docs/acp-compatibility.md` for protocol
  behavior) in the same change. ASCII only, no emoji.
- Conventional-commit prefixes (`feat:`, `fix:`, `test:`, `docs:`) describing
  behavior. Please do not rewrite or remove historical QA records under
  `docs/qa/`; add new evidence alongside instead.

See `docs/development.md` for the full workflow, layout, and test-writing
guidance.
