# opencode-vibe-provider (`vibe-agent`)

OpenCode v2 provider plugin that registers every model the official Mistral
Vibe harness (`vibe-acp`) advertises as a native OpenCode model
(`vibe-agent/<alias>`, thinking levels as `#variants`), backed by ACP v1
over stdio through the shared `vibe-acp-client` facade. Full behavior,
discovery, limits, and internals: [`docs/vibe-provider.md`](https://github.com/Vdimitrov73/vibe-acp-client/blob/main/docs/vibe-provider.md).

## Requirements

- Node.js >= 22.19.0 (verified with Node 22.24.0) and npm. The provider's
  OpenCode v2 host SDK (`@opencode/plugin` -> `@opencode/util` ->
  `@effect/platform-node` -> `undici` 8) declares this floor; the root facade
  and CLI declare the same floor in `engines`, so one Node version serves both
  packages.
- OpenCode **v2** with the V2 plugin API (`@opencode/plugin@^2.0.0`). The V1
  API and any v3+ runtime are out of scope. Last tested with OpenCode 2.7.0 on
  Linux (WSL) and Windows; no other release is claimed as tested.
- The official Vibe CLI, installed and authenticated, providing `vibe-acp`.
  This plugin never reads or manages Vibe credentials.
- A project directory you want the agent to work in.
- Git only for the Git source-checkout install (not for the npm install).

Check the prerequisites:

```sh
node --version      # must be >= 22.19.0
npm --version
opencode --version  # must be OpenCode v2.x
vibe --version
vibe-acp --version
git --version       # source-checkout install only
```

Install the Vibe CLI per the current official guide
(https://docs.mistral.ai/vibe/code/cli/install-setup):

**Windows PowerShell:**

```powershell
powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
uv tool install --python 3.14 mistral-vibe
```

**Linux, WSL and macOS** (official installer; it installs uv if needed):

```sh
curl -LsSf https://mistral.ai/vibe/install.sh | bash
```

Or, with uv already installed:

```sh
uv tool install --python 3.14 mistral-vibe
```

Then authenticate and verify:

```sh
vibe --setup      # browser sign-in or API key
vibe --version
vibe-acp --version
```

`vibe --setup` opens the official setup wizard, where you can sign in through a
browser with a Mistral account or paste an API key (including another compatible
provider). If the installer reports that `vibe` is not on `PATH`, add the
directory it prints to your shell profile or environment, restart the terminal,
and retry the version checks. `vibe --setup` can be re-run at any time;
`vibe-acp --setup` is also accepted.

Windows and WSL are separate execution environments. Each OpenCode runtime must
be able to locate and execute its own `vibe-acp`; a Windows Vibe installation is
not automatically available to OpenCode running in WSL (or vice versa). Install
and authenticate Vibe in the environment that runs OpenCode.

Full prerequisites, platform notes, npm troubleshooting and uninstall steps:
[`README.md`](https://github.com/Vdimitrov73/vibe-acp-client/blob/main/README.md) and [`docs/troubleshooting.md`](https://github.com/Vdimitrov73/vibe-acp-client/blob/main/docs/troubleshooting.md).

## Install (npm, recommended)

This package is published on npm as `opencode-vibe-provider` and depends on the
published `vibe-acp-client` facade by semver. Add it to the global OpenCode
configuration file `~/.config/opencode/opencode.json` (or `opencode.jsonc`),
which on Windows is `%USERPROFILE%\.config\opencode\opencode.json` (or
`opencode.jsonc`). Back it up first.

Add one entry to the existing `plugins` array; keep every existing key and
plugin entry. Only the object below belongs in `plugins`:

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

Merged into a config that already has settings and plugins:

```json
{
  "model": "existing/provider-model",
  "plugins": [
    "an-existing-plugin",
    {
      "package": "opencode-vibe-provider",
      "options": { "concurrency": 2 }
    }
  ]
}
```

Restart OpenCode. OpenCode v2 resolves `opencode-vibe-provider` from the npm
registry and installs it together with `vibe-acp-client` in its own plugin
cache, with lifecycle scripts disabled. No checkout or absolute path is
needed. This npm configuration is verified on both Windows native and
Linux/WSL without cloning the repository. `vibe-agent/<alias>` models appear
in the model picker. If the harness
is missing or too old, the plugin publishes a placeholder model that streams
the install/upgrade command instead of failing to load. Each OpenCode runtime
must still be able to locate and execute its own `vibe-acp`; if discovery
misses it, set `"binary"` in `vibe-agent.json` (global OpenCode config
directory) to that environment's absolute `vibe-acp` path. No command in this
repository writes your OpenCode configuration.

## Update the npm package

OpenCode stays on the version it first installed until you update it. The commands
are the same in PowerShell, WSL, Linux and macOS. Windows and WSL have separate
installs, so run them in each environment:

```sh
npm view opencode-vibe-provider version
opencode models
opencode plugin list
opencode plugin update opencode-vibe-provider
opencode plugin list
```

- `opencode models` loads the plugin. On a freshly started service, the update
  otherwise fails with `Plugin is not configured`. If it prints
  `No plugins were active`, wait until `opencode plugin list` shows the plugin.
- The update can take several minutes on Windows. Let it finish.
- The last `opencode plugin list` can lag. If it still shows the old version, run
  it again after a few seconds.
- No restart is needed: the running service loads the new version. Update while
  no Vibe turn is running, because the reload closes live `vibe-acp` sessions.

Automatic updates and what to do when an update fails:
[`README.md`](https://github.com/Vdimitrov73/vibe-acp-client/blob/main/README.md#upgrading-opencode-vibe-provider)
and [`docs/troubleshooting.md`](https://github.com/Vdimitrov73/vibe-acp-client/blob/main/docs/troubleshooting.md#upgrading-opencode-vibe-provider).

## Developer / Source Installation

Clone the `v0.5.12` tag. GitLab is the primary repository:

```sh
git clone --branch v0.5.12 --depth 1 https://gitlab.com/vdimitrov_73/vibe-acp-client.git
cd vibe-acp-client
```

GitHub is an alternative mirror:

```sh
git clone --branch v0.5.12 --depth 1 https://github.com/vdimitrov73/vibe-acp-client.git
cd vibe-acp-client
```

From the repository root, install and build both packages in the required
order:

```sh
npm run setup
```

`npm run setup` runs the cross-platform Node setup script
(`scripts/setup-source.mjs`):

1. Root: `npm ci` and `npm run build` (installs dependencies, builds the shared
   facade and diagnostic CLI).
2. Packs the freshly built root package into a temporary directory.
3. Provider: `npm ci` (installs dependencies, including the
   published `vibe-acp-client@^0.5.12` semver dependency from the npm registry).
4. Installs the freshly packed local root tarball over the provider's
   `node_modules/vibe-acp-client` copy with
   `--no-save --ignore-scripts`, so the checkout always runs its own root code
   without modifying manifests or lockfiles while preserving the locked
   dependency versions.
5. Provider: `npm run build`.

Always build the root first so the local tarball overlay contains the latest
`dist/`.

If `npm run setup` fails with `EALLOWSCRIPTS`, a restrictive user-level npm
configuration (for example `allow-scripts`) is interfering with the nested
install command. Do not disable npm script security or globally approve all
scripts; run the equivalent individual commands instead:

```sh
# root first
npm ci
npm run build

# then provider
cd opencode-vibe-provider
npm ci
npm run build
```

> **Windows + WSL caveat:** run setup with the Node/npm of the OpenCode runtime
> that will load the plugin. OpenCode must be able to resolve the provider's
> `vibe-acp-client` dependency from its own environment. If an older checkout
> still contains a `node_modules` link or a stale local copy, re-run setup or
> `npm ci` so the installed dependency is a real package directory. Details:
> [`docs/troubleshooting.md`](https://github.com/Vdimitrov73/vibe-acp-client/blob/main/docs/troubleshooting.md), "Windows notes".

### Configure OpenCode for a source installation

The global OpenCode configuration file is `~/.config/opencode/opencode.json`
(or `opencode.jsonc`), which on Windows is
`%USERPROFILE%\.config\opencode\opencode.json` (or `opencode.jsonc`). Back it up
first. Merge one entry into the existing `plugins` array; do not replace other
configuration or plugins.

**Windows native** (absolute path; backslashes JSON-escaped):

```json
{
  "plugins": [
    {
      "package": "C:\\Users\\you\\vibe-acp-client\\opencode-vibe-provider",
      "options": { "concurrency": 2 }
    }
  ]
}
```

**Linux/WSL** (absolute path):

```json
{
  "plugins": [
    {
      "package": "/home/you/vibe-acp-client/opencode-vibe-provider",
      "options": { "concurrency": 2 }
    }
  ]
}
```

**WSL using a Windows checkout through `/mnt/c`:**

```json
{
  "plugins": [
    {
      "package": "/mnt/c/Users/you/vibe-acp-client/opencode-vibe-provider",
      "options": { "concurrency": 2 }
    }
  ]
}
```

Merged into a config that already has settings and plugins:

```json
{
  "model": "existing/provider-model",
  "plugins": [
    "an-existing-plugin",
    {
      "package": "/absolute/path/to/opencode-vibe-provider",
      "options": { "concurrency": 2 }
    }
  ]
}
```

Replace the placeholder path with the actual absolute checkout path. Each
OpenCode runtime must be able to locate and execute its own `vibe-acp`; if
discovery misses it, set `"binary"` in `vibe-agent.json` to that environment's
absolute `vibe-acp` path. Restart OpenCode. `vibe-agent/<alias>`
models appear in the model picker. If the harness is missing or too old, the
plugin publishes a placeholder model that streams the install/upgrade command
instead of failing to load. No command in this repository writes your OpenCode
configuration.

## Options (summary)

Plugin options: `prestart`, `idleTimeout`, `minVersion`,
`idleTimeoutMinutes`, `concurrency`, `startupTimeoutMs` (spawn plus ACP
`initialize` handshake budget, default 45 s), `promptIdleTimeoutMs` (silence
window for a streaming prompt, default 300 s), `elicitationUnseenGraceMs`
(unanswered-question grace, default 120 s) and `elicitationTransport`. The same
keys can be set in `vibe-agent.json` (global OpenCode config directory), which
wins over plugin options.

These keys are file-only: `binary`, `args`, `bridgeBinary`, `allowPayg`,
`thinking`, `thinkingByModel` and `hostTools`. Set them in the
user-global `vibe-agent.json`; passed as plugin options they are refused with a
warning, so a cloned project cannot choose what gets executed or relax
security. For example:

```json
{ "binary": "/home/you/.local/bin/vibe-acp" }
```

**`hostTools` is disabled by default**; enable individual host tools for Vibe by
listing them in `vibe-agent.json`. See
[`docs/vibe-provider.md`](https://github.com/Vdimitrov73/vibe-acp-client/blob/main/docs/vibe-provider.md) for the full table.

Thinking levels are resolved against the live session's advertised options
(upward-first clamping with visible warnings), and a rejected write for the
advertised thinking option/value falls back once per session/model without
replaying the prompt. Vibe may persist model/thinking preferences in shared
user configuration; this release does not isolate those preferences or
eliminate cross-session write races, and requested versus effective thinking
levels may differ after fallback.

## Model catalogue cache

Discovery results are cached for 6 hours in `vibe-agent-catalog.json` under
the OpenCode config directory (`OPENCODE_CONFIG_DIR`, else
`$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`). The cache key includes
the resolved `vibe-acp` binary path and mtime, the Vibe `config.toml` path and
mtime when present, and the cache schema version. A fresh matching cache entry
skips discovery without spawning a session. If a valid cache entry exists but
its TTL expired or its fingerprint changed (for example after editing
`config.toml` or upgrading `vibe-acp`), the cached catalogue is still returned
immediately so startup never blocks on a slow `vibe-acp` cold start, and one
deduplicated non-blocking background probe refreshes the cache file atomically.
Background refreshes are skipped when the cache was written within the last few
seconds, preventing a multi-directory boot stampede. Only a missing or
malformed cache (first run) awaits discovery synchronously; placeholder results
are never cached.

To rebuild the cache immediately, remove it with
`npx vibe-acp-client --refresh-catalog`, or start OpenCode with
`VIBE_REFRESH_CATALOG=1` to force the next activation to bypass the cache and
await a fresh synchronous discovery. This does not change the installed plugin
version; for that, see [Update the npm package](#update-the-npm-package).

## Turn diagnostics

Each settled persistent turn records one fixed-vocabulary reuse/rebuild
reason and outcome in a bounded in-memory ring exposed through
`rpc.opencode-vibe-provider.turns` (and the optional `turn` event). For an
on-disk JSONL trace, set `VIBE_ACP_DEBUG` to an absolute path before starting
OpenCode:

```sh
VIBE_ACP_DEBUG=/absolute/path/vibe-turns.jsonl opencode
npx vibe-provider-trace /absolute/path/vibe-turns.jsonl
```

The trace contains only enums, a sequence counter, and a duration bucket -
never prompts, paths, session ids, model/config values, environment values,
or error messages. It is bounded at 1 MiB; a relative path or I/O failure
disables the file after one warning without affecting turns; trace I/O
failure never fails a model turn. The status command reads only the file
passed to it, skips torn or malformed lines, and prints counts by reason and
outcome. The `./trace` package export exposes the same summarizer.

## Security in one paragraph

Vibe's own builtin tools run inside the `vibe-acp` process and are **not
sandboxed** by this plugin (finding F2, [`SECURITY.md`](https://github.com/Vdimitrov73/vibe-acp-client/blob/main/SECURITY.md));
OpenCode's permission rules answer Vibe's requests, and every grant is for one
call only. By default those rules allow most actions without a prompt; see
[how to get prompts](https://github.com/Vdimitrov73/vibe-acp-client/blob/main/docs/troubleshooting.md#no-permission-prompt-appears).
No agent loop, no direct Mistral API, no credential access, no network server
(sole exception: the off-by-default host-tools bridge's local IPC socket under
the temp directory, no TCP).

## Verify

With the npm install, run the optional non-billable diagnostic:

```sh
npx vibe-acp-client --check   # or: vibe-acp-client --check (global CLI)
```

You can also install the diagnostic CLI globally with
`npm install -g vibe-acp-client` (append `@0.5.12` to pin this release). From a
source checkout root, run the non-billable diagnostic:

```sh
node dist/cli/main.js --check        # root diagnostic against real vibe-acp
```

From this package directory, the equivalent entry is
`node ../dist/cli/main.js --check`. `--check` performs only discovery and the
ACP handshake; it never sends a model prompt and is never billable.

Then open OpenCode in a project directory, select a `vibe-agent/<alias>` model,
and send a simple first prompt, for example:

```
Reply with OK and name the current directory.
```

Testing is optional contributor verification, not required for installation:

```sh
cd opencode-vibe-provider && npm test
```

The suite includes unit and fake-agent integration tests plus real-host suites
(`loading`, `form-visibility`, `elicitation-e2e`) that skip unless
`OPENCODE_TEST_BIN` points at an OpenCode executable or `opencode` is on
`PATH`. On OpenCode 2.7.0 the last runs passed 512 of 512 tests on WSL, and 500
on Windows with 12 skipped. These suites use the fake agent, and no test sends a
prompt to the real harness. The real Mistral Vibe 3.2.10 was checked by hand in
interactive sessions on both systems. No other release is claimed as tested.

Both packages need Node.js >= 22.19.0.

## Uninstall

1. Back up the global OpenCode configuration and remove only the
   `opencode-vibe-provider` entry from its `plugins` array. Keep other keys and
   other OpenCode plugins, then restart OpenCode.
2. For a source checkout, remove the local checkout if no longer needed:
   - POSIX/WSL: `rm -rf /absolute/path/to/vibe-acp-client`
   - Windows PowerShell:
     `Remove-Item -Recurse -Force C:\path\to\vibe-acp-client`

This does not remove Vibe credentials or configuration (`~/.vibe` and the OS
keyring) or other OpenCode plugins.

## License

MIT License (see [`LICENSE`](LICENSE)). Parts of this package are adapted from
PVLPM/opencode-vibe-agent under MIT; see [`NOTICE`](NOTICE).
