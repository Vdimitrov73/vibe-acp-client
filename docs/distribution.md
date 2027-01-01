# Distribution model and package readiness

## Decision

Distribution is dual-mode around the OpenCode provider plugin:

- **Recommended for users:** install `opencode-vibe-provider` from npm through
  OpenCode's `plugins` configuration. OpenCode resolves the published provider
  and its published `vibe-acp-client` facade dependency.
- **Supported for developers and pinned source builds:** clone the Git
  repository, run `npm run setup`, and register the provider by absolute
  checkout path.

The repository names and publishes its packages consistently:

- Root package: `vibe-acp-client` at version `0.5.11`, public on npm (no
  `"private": true`), with repository, homepage and issue URLs under
  `https://gitlab.com/vdimitrov_73/vibe-acp-client`.
- Provider package: `opencode-vibe-provider` at version `0.5.11`, public (no
  `"private": true`), with `"vibe-acp-client": "^0.5.11"` resolved from the npm
  registry and the same GitLab repository, homepage and issue URLs.
- GitHub is a mirror of the primary GitLab repository; references use the same
  repository name, `vibe-acp-client`.

## Components and installation boundary

| Component | Location | Consumer | Distribution form |
|---|---|---|---|
| Diagnostic CLI | `src/cli/` | `node dist/cli/main.js --check`, `npx vibe-acp-client --check`, or the installed `vibe-acp-client` bin | Root package; `--check` handshake only |
| Shared facade | `src/vibe/` | Imported as `vibe-acp-client/vibe` by the provider | Root package; published dependency from the provider |
| OpenCode provider | `opencode-vibe-provider/` | OpenCode v2, installed from npm or registered by absolute checkout path | Provider package; depends on the published root package by semver |

Both packages are installed from the npm registry in the recommended setup. A
Git checkout builds the same two packages, with `scripts/setup-source.mjs`
overlaying the locally built root tarball over the provider's registry copy so
the checkout tests its own root code. There is no local `file:..` dependency and
no `opencode-vibe-provider/.npmrc` in the published layout.

## Root package publication metadata

The root manifest carries the metadata npm consumers need:

- `name`: `vibe-acp-client`
- `version`: `0.5.11`
- `repository`: `git+https://gitlab.com/vdimitrov_73/vibe-acp-client.git`
- `homepage`: `https://gitlab.com/vdimitrov_73/vibe-acp-client#readme`
- `bugs`: `https://gitlab.com/vdimitrov_73/vibe-acp-client/-/issues`
- `author`: `vdimitrov73`
- `keywords`: `opencode`, `mistral`, `vibe`, `agent-client-protocol`, `acp`,
  `diagnostics`, `cli`
- single `bin`: `{"vibe-acp-client": "dist/cli/main.js"}`
- `files`: `dist/`, `bin/`, `README.md`, `LICENSE`, `NOTICE`

The root tarball ships the `bin/vibe-acp-client.js` launcher alongside the
compiled `dist/cli/main.js` entry. No legacy package name, binary alias, config
directory, environment variable or router symbol is kept.

## Provider package publication metadata

The provider manifest carries matching publication metadata:

- `name`: `opencode-vibe-provider`
- `version`: `0.5.11`
- `repository`: `git+https://gitlab.com/vdimitrov_73/vibe-acp-client.git`
- `homepage`: `https://gitlab.com/vdimitrov_73/vibe-acp-client#readme`
- `bugs`: `https://gitlab.com/vdimitrov_73/vibe-acp-client/-/issues`
- `author`: `vdimitrov73`
- `keywords`: `opencode`, `mistral`, `vibe`, `agent-client-protocol`, `acp`,
  `provider`, `plugin`
- `engines.node`: `>=22.19.0`
- `dependencies.vibe-acp-client`: `^0.5.11`
- `bin`: `{"vibe-provider-trace": "./dist/trace-cli.js"}`
- `exports`: `.` -> `./dist/index.js`, `./tui` -> `./dist/tui.js`,
  `./trace` -> `./dist/trace-status.js`
- `files`: `dist/`, `skills/`, `README.md`, `LICENSE`, `NOTICE`

The provider tarball ships the compiled plugin `dist/`, including the thinking
and trace modules, the `dist/trace-cli.js` bin entry, the host-tools bridge
script `dist/bridge.mjs`, the bundled host-tools skill, `README.md`, `LICENSE`
and `NOTICE`. It resolves `vibe-acp-client@0.5.11` from
`https://registry.npmjs.org`.

## Version and manifest gates

`npm run check:versions` (`scripts/check-release-versions.mjs`) checks:

1. `package.json` version.
2. `opencode-vibe-provider/package.json` version.
3. `package-lock.json` `packages[""].version`.
4. `opencode-vibe-provider/package-lock.json` `packages[""].version`.
5. `opencode-vibe-provider/package-lock.json`
   `packages["node_modules/vibe-acp-client"].version`.

It also checks that release tags, package pins and caret dependency ranges in
the user-facing docs name the current version, so an old install or clone
instruction fails CI. It verifies package identities, that neither package is private, that the
provider dependency is a caret semver range satisfied by the root version and
the locked facade version, and that the provider lock's facade tarball resolves
from `https://registry.npmjs.org/vibe-acp-client/-/vibe-acp-client-0.5.11.tgz`.
Release tags matching `^v\d+\.\d+\.\d+$` must equal `v<version>`. No pipeline
runs for a tag, so check the tag yourself before pushing it:

```sh
npm run check:versions -- v0.5.11
```

`npm run audit:mandate` (`scripts/audit-mandate.mjs`) checks the root and
provider manifests: package identity, public state, ESM, Node floor, the one
allowed bin entry of each, packaged `LICENSE`/`NOTICE`, dependency allowlists,
and the provider's caret semver facade dependency. It also scans source, tests, scripts
and provider source for forbidden APIs and dependency patterns.

## Developer setup script

`npm run setup` runs `scripts/setup-source.mjs` with Node builtins only,
argument arrays and `shell: false`. It does not modify either committed manifest
or lockfile:

1. Root `npm ci` and `npm run build`.
2. Pack the freshly built root tarball to a temporary directory.
3. Provider `npm ci` (resolves `vibe-acp-client@^0.5.11` from the npm registry)
   and `npm run build`.
4. Install the local root tarball over the provider's
   `node_modules/vibe-acp-client` copy with `--no-save --ignore-scripts`,
   preserving the locked dependency versions.

The checkout therefore tests its own root build without changing the committed
provider dependency. Run setup with the Node/npm of the OpenCode runtime that
will load the plugin.

## Windows and WSL packaging notes

On Windows, run setup with the Node/npm of the Windows OpenCode runtime. The
provider resolves its `vibe-acp-client@^0.5.11` dependency from the npm registry
as a normal package copy. For a source checkout, setup replaces that copy with a
real directory from the local root tarball. If an older tree still contains a
`node_modules` symlink or stale local copy, remove the provider's `node_modules`
and re-run setup (or `npm ci`), and restart OpenCode. Details are in
`docs/troubleshooting.md`, "Windows notes".

## Packed smoke test boundary

`scripts/smoke-packed.mjs` packs the root and provider tarballs and verifies:

- both tarballs carry the required `LICENSE`, `NOTICE`, `README.md` and `dist/`
  entries, and the root tarball has only the single `vibe-acp-client` bin
  launcher;
- the root tarball installs in a clean temp directory with
  `npm install --omit=dev --ignore-scripts`, its runtime dependencies are
  present, and the installed CLI `--check` reports `result: ok` against the fake
  agent;
- the provider tarball installs independently in a clean temp directory with
  `npm install --omit=dev --ignore-scripts`, pulls
  `vibe-acp-client@0.5.11` from `https://registry.npmjs.org`, resolves the
  installed facade as a package copy, and imports the provider default export
  cleanly.

It does not publish or run lifecycle scripts.

## CI and release process

- GitLab CI runs verification per merge request, on `main` and on manual web
  pipelines. It runs Linux and Windows verification on Node 22.24.0, including
  the version gate, build, typecheck, lint, mandate audit, tests, tarball
  checks and packed-package smoke. Pre-publish verification installs the
  provider against the locally packed root tarball; `smoke-packed` runs in
  `verify` when the root version is already published and runs unconditionally
  in `publish-npm` after root publication.
- `publish-npm` is a manual `main` job using npm Trusted Publishing. It
  publishes `vibe-acp-client` first, waits for the version to appear on
  npmjs.org, then installs, builds, smoke-tests and publishes
  `opencode-vibe-provider`. There is no publish credential in the repository.
- GitHub Actions runs the same verification on pushes to `main`, pull requests
  and manual dispatch on Node 22.24.0.
- `.github/workflows/publish.yml` is the manual GitHub publish workflow. It
  publishes the same two packages in the same order, and it stops before
  anything else unless the CI workflow has already passed for the exact commit.
  Nothing publishes on a push or a tag.
- Both publish jobs run on Node 24.15.0. The GitHub one pins its actions to
  commit SHAs; update the SHA and its version comment together.
- Keep `package-lock.json` and `opencode-vibe-provider/package-lock.json`
  committed. Both lockfiles are regenerated cleanly under Node 24.15.0 and npm
  12.0.2; both packages retain the `engines.node >=22.19.0` floor.
