# vibe-acp-client

Mistral Vibe as a native OpenCode provider, plus the shared ACP client that
backs it and a non-billable diagnostic CLI for the official Vibe harness
(`vibe-acp`).

`opencode-vibe-provider/` registers Vibe as the OpenCode provider `vibe-agent`:
every model alias the installed `vibe-acp` advertises becomes a selectable
OpenCode model (`vibe-agent/<alias>`, each thinking level a variant), backed by
ACP v1 over stdio, with one persistent Vibe session per OpenCode session and no
delegation prompt. That is the primary way to use this project. The shared
facade (`src/vibe/`) is the ACP runtime it calls; the standalone binary
(`src/cli/`) is a diagnostic only, useful for checking a harness installation
without spending a token.

## What it is, and is not

`vibe-acp` is the only agent. It is spawned as a subprocess, owns the model
conversation, authentication and session storage, and speaks JSON-RPC 2.0
(newline-delimited) on stdio. Mistral documents and supports using this harness
from third-party IDE clients over ACP
(https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides); this project relies
only on that documented interface.

This project is a **pure ACP client**. It has

- no agent loop and no tool implementations of its own;
- no direct Mistral API calls (no `@mistralai/*`, no API host, no API key);
- no credential access (never reads a keyring, `.env` or environment secrets,
  and never logs them). The client never opens `~/.vibe`; the OpenCode provider
  reads only model metadata and `AGENTS.md` there (see
  [SECURITY.md](SECURITY.md));
- no network server and no shell string execution.

Both packages are published on npm as `vibe-acp-client` (the shared facade and
diagnostic CLI) and `opencode-vibe-provider` (the OpenCode provider plugin,
which depends on `vibe-acp-client` by semver). The recommended install is npm;
a Git source checkout remains supported for development and pinned source
builds. See [docs/distribution.md](docs/distribution.md).

## Prerequisites

- **Node.js >= 22.19.0** and npm (verified with Node 22.24.0 and npm 10.8.2;
  the v0.5.12 root lockfile is generated with Node 24.15.0 and npm 12.0.2). One
  floor covers both packages: the provider's OpenCode v2 host SDK
  (`@opencode/plugin` -> `@opencode/util` -> `@effect/platform-node` -> `undici`
  8) declares it.
- **OpenCode v2** with the V2 plugin API (`@opencode/plugin@^2.0.0`). The V1
  plugin API and any v3+ runtime are out of scope. Last tested with OpenCode
  2.7.0 on Linux (WSL) and Windows; see
  [what was run](docs/vibe-provider.md#verification). Other releases are not
  claimed as tested.
- The official **Vibe CLI**, installed and authenticated, providing `vibe-acp`
  (discovery checks `PATH` and the usual uv/pip install locations).
- **Git** for the source-checkout install (not needed for the recommended npm
  plugin install).
- A project directory you want the agent to work in.

Verify the tools before installing:

```sh
node --version      # must be >= 22.19.0
npm --version
opencode --version  # must be OpenCode v2.x
vibe --version
vibe-acp --version
git --version       # source-checkout install only
```

### Install the Vibe CLI

Follow the current official guide:
https://docs.mistral.ai/vibe/code/cli/install-setup

On **Windows PowerShell**, install uv, then install Vibe with Python 3.14:

```powershell
powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
uv tool install --python 3.14 mistral-vibe
```

On **Linux, WSL and macOS**, use the official Mistral installer (it installs uv
if needed and puts `vibe` and `vibe-acp` in uv's tool bin directory):

```sh
curl -LsSf https://mistral.ai/vibe/install.sh | bash
```

Or, if you already manage uv yourself, use the equivalent uv installation:

```sh
uv tool install --python 3.14 mistral-vibe
```

Then authenticate and verify:

```sh
vibe --setup      # browser sign-in or API key, per the official guide
vibe --version
vibe-acp --version
```

`vibe --setup` is the official setup wizard: choose browser sign-in with a
Mistral account or paste an API key (including another compatible provider).
If the installer says `vibe` is not on `PATH`, add the directory it prints to
your shell profile or environment, restart the terminal so the new `PATH` is
loaded, and re-run the version checks. The setup wizard can be re-run at any
time with `vibe --setup`; `vibe-acp --setup` is also accepted.

If Vibe is not authenticated, the harness answers `-32000` and the client tells
you to run the official setup. This project never reads or manages Vibe
credentials.

### Windows and WSL are separate environments

Windows and WSL are separate execution environments. Each OpenCode runtime
spawns and discovers its own `vibe-acp` from its own environment: a Vibe CLI
installed in Windows is not automatically available to OpenCode running in WSL
(and the reverse is also true). Install, authenticate and verify Vibe in the
environment where OpenCode runs. On Windows use Windows paths; in WSL use Linux
paths and a WSL-installed `vibe-acp` (or set `binary` in that environment's
`vibe-agent.json` to an executable that WSL can actually run).

## Install

The recommended install is npm, which needs no repository clone. Developers
who need a pinned source build can use the Git checkout described under
[Developer / Source Installation](#developer--source-installation). Both modes
configure the same provider.

### Recommended: npm installation

Add the provider package to the global OpenCode configuration file
`~/.config/opencode/opencode.json` (or `opencode.jsonc`), which on Windows is
`%USERPROFILE%\.config\opencode\opencode.json` (or `opencode.jsonc`). Back it up
first.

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

For example, merge it into a configuration that already has other settings and
plugins without replacing them:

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

Restart OpenCode. On activation, OpenCode v2 resolves `opencode-vibe-provider`
from the npm registry, installs it and its `vibe-acp-client` dependency in
OpenCode's plugin cache with lifecycle scripts disabled, and loads the plugin.
No repository clone or absolute path is required, and each OpenCode runtime
resolves its own package installation. This npm configuration is verified on
both Windows native and Linux/WSL without cloning the repository. The runtime
must still be able to locate and execute its own `vibe-acp`; if discovery
misses it, set `"binary"` in `vibe-agent.json` (global OpenCode config
directory) to that environment's absolute `vibe-acp` path.

The diagnostic CLI is optional for npm users. Run it without a global install
with `npx vibe-acp-client --check`, or install the `vibe-acp-client` CLI
globally with `npm install -g vibe-acp-client` and run
`vibe-acp-client --check`. Append `@0.5.12` to either command to pin this
release.

`vibe-agent/<alias>` models then appear in the model picker. If the harness is
missing or below the supported floor, the plugin publishes a placeholder model
(`vibe-agent/vibe-not-installed` or `vibe-agent/vibe-outdated`) that streams
the install or upgrade command instead of failing to load. No command in this
repository writes your OpenCode configuration.

Install/per-option detail: [opencode-vibe-provider/README.md](opencode-vibe-provider/README.md)
and [docs/vibe-provider.md](docs/vibe-provider.md).

## Developer / Source Installation

Clone the release tag with Git. GitLab is the primary repository:

```sh
git clone --branch v0.5.12 --depth 1 https://gitlab.com/vdimitrov_73/vibe-acp-client.git
cd vibe-acp-client
```

GitHub is an alternative mirror:

```sh
git clone --branch v0.5.12 --depth 1 https://github.com/vdimitrov73/vibe-acp-client.git
cd vibe-acp-client
```

Then install and build both packages from the repository root:

```sh
npm run setup
```

`npm run setup` runs the cross-platform Node setup script
(`scripts/setup-source.mjs`). It performs, in order:

1. `npm ci` and `npm run build` in the repository root (installs root
   dependencies and compiles the shared facade and diagnostic CLI).
2. Packs the freshly built root package into a temporary directory.
3. `npm ci` in `opencode-vibe-provider/` (installs provider
   dependencies, including the published `vibe-acp-client@^0.5.12` semver
   dependency from the npm registry).
4. Installs the freshly packed local root tarball over the provider's
   `node_modules/vibe-acp-client` copy with
   `--no-save --ignore-scripts`, so the checkout always runs its own local
   root code without modifying either committed manifest or lockfile while
   preserving the locked dependency versions.
5. `npm run build` in `opencode-vibe-provider/`.

The two-package layout is intentional; there are no npm workspaces. Build the
root first and re-run the provider install after every root rebuild so the
provider's copy contains the latest `dist/`. Run setup with the Node/npm of the
environment whose OpenCode will load the plugin.

### npm `EALLOWSCRIPTS` troubleshooting (source install)

If `npm run setup` fails with `EALLOWSCRIPTS`, a restrictive user-level npm
configuration (for example `allow-scripts`) is interfering with the nested
install command. Do not disable npm script security or globally approve all
scripts. Run the same steps as individual root/provider commands instead:

```sh
# root first
npm ci
npm run build

# then provider
cd opencode-vibe-provider
npm ci
npm run build
```

### Configure OpenCode for a source installation

After the source build, register the provider by its absolute checkout path in
`~/.config/opencode/opencode.json` (or `opencode.jsonc`). Back up the file
first. Add one entry to the existing `plugins` array; keep every existing key
and plugin entry. Only the object below belongs in `plugins`:

**Windows native** (absolute path; backslashes must be JSON-escaped):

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

**Linux/WSL** (absolute path to the checkout):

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

**WSL using a Windows checkout through `/mnt/c`**:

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

For example, merge it into a configuration that already has other settings and
plugins without replacing them:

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

Replace the placeholder path with the actual absolute checkout path for the
OpenCode runtime you are configuring. Each runtime must be able to locate and
execute its own `vibe-acp`; if discovery misses it, set `"binary"` in
`vibe-agent.json` to that environment's absolute `vibe-acp` path. Restart
OpenCode after editing the config.

`vibe-agent/<alias>` models then appear in the model picker. If the harness is
missing or below the supported floor, the plugin publishes a placeholder model
(`vibe-agent/vibe-not-installed` or `vibe-agent/vibe-outdated`) that streams
the install or upgrade command instead of failing to load. No command in this
repository writes your OpenCode configuration.

## Verify

With the npm install, run the optional non-billable diagnostic:

```sh
npx vibe-acp-client --check   # or: vibe-acp-client --check (global CLI)
```

You can also install the diagnostic CLI globally with
`npm install -g vibe-acp-client` (append `@0.5.12` to pin this release). From a
source checkout, run the diagnostic from the repository root:

```sh
node dist/cli/main.js --check                 # spawn, handshake, shut down
```

`--check` never calls `session/new` and never sends `session/prompt`, so it is
never billable. Excerpt of the output on a working install:

```
vibe-acp-client --check
platform: linux
executable: /home/user/.local/bin/vibe-acp
discoverySource: known-location
protocolVersion: 1
agentInfo.name: @mistralai/mistral-vibe
agentInfo.version: 3.2.2
result: ok
```

Then open OpenCode in a project directory, select a `vibe-agent/<alias>` model,
and send a simple first prompt, for example:

```
Reply with OK and name the current directory.
```

## Upgrading opencode-vibe-provider

With `"package": "opencode-vibe-provider"` in the configuration, OpenCode stays on
the version it first installed until you update it. The commands are the same in
PowerShell, WSL, Linux and macOS. Windows and WSL have separate installs, so run
them in each environment:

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

To follow new releases automatically, use
`"package": "opencode-vibe-provider@latest"` instead. OpenCode then
[checks at startup and every 24 hours](https://opencode.ai/docs/plugins/) and
reloads the plugin when it finds a newer version, which can also happen during a
Vibe turn.

If an update fails, see
[docs/troubleshooting.md](docs/troubleshooting.md#upgrading-opencode-vibe-provider).

The model catalogue cache is separate: its key includes the resolved
`vibe-acp` path and mtime, the Vibe `config.toml` path and mtime when present,
and the cache schema version, so changing Vibe models or upgrading `vibe-acp`
invalidates it automatically. To rebuild it immediately on demand, run
`npx vibe-acp-client --refresh-catalog` (or set `VIBE_REFRESH_CATALOG=1` for the
next OpenCode start).

Discovery at provider activation is also prompt-free: `initialize`,
`session/new`, a `session/set_config_option` switch per advertised model, and a
read-back of thinking choices.

Testing is optional contributor verification, not required to install or use
the plugin:

```sh
cd opencode-vibe-provider && npm test
```

The provider suite includes unit and fake-agent integration tests plus
real-host suites (`loading`, `form-visibility`, `elicitation-e2e`) that skip
unless `OPENCODE_TEST_BIN` points at an OpenCode executable or `opencode` is on
`PATH`. On OpenCode 2.7.0 the last runs passed 512 of 512 tests on WSL, and 500
on Windows with 12 skipped. These suites use the fake agent, and no test sends a
prompt to the real harness. The real Mistral Vibe 3.2.10 was checked by hand in
[interactive sessions](docs/vibe-provider.md#verification) on both systems. No
other release is claimed as tested.

## Configuration

The client owns a platform config directory outside `~/.vibe` (`config.json` and
a file-only, redacted `logs/app.log`):

- Linux: `$XDG_CONFIG_HOME/vibe-acp-client` (default
  `~/.config/vibe-acp-client`)
- macOS: `~/Library/Application Support/vibe-acp-client`
- Windows: `%APPDATA%\vibe-acp-client`

`VIBE_ACP_CLIENT_CONFIG_DIR` overrides the whole tree (absolute paths only,
never inside `~/.vibe`). Logs are never written to stdout; Vibe keeps its own
logs under `~/.vibe/logs`.

Provider options (`prestart`, `idleTimeout`, `minVersion`, `idleTimeoutMinutes`,
`concurrency`, `startupTimeoutMs`, `promptIdleTimeoutMs`,
`elicitationUnseenGraceMs`, `elicitationTransport`) are summarized in
[opencode-vibe-provider/README.md](opencode-vibe-provider/README.md). The
executable and security-sensitive settings (`binary`, `args`, `bridgeBinary`,
`allowPayg`, `thinking`, `thinkingByModel`, `hostTools`) are
file-only, in the user-global `vibe-agent.json` under the OpenCode config
directory, and are refused when passed as plugin options. The host-tools bridge
is **off by default**; list individual host tools in `vibe-agent.json` to enable
them for Vibe.

Thinking levels are resolved against each live session's advertised options,
with upward-first clamping and visible warnings. A rejected write for the
advertised thinking option/value falls back once per session/model and
proceeds without replaying the prompt, while unrelated config rejections still
fail. Vibe may persist model/thinking preferences in shared user
configuration; this release does not isolate those preferences or eliminate
cross-session write races, and requested and effective thinking levels may
differ after fallback. For optional per-turn diagnostics, see the provider's
[`VIBE_ACP_DEBUG` JSONL trace and `vibe-provider-trace` command](opencode-vibe-provider/README.md#turn-diagnostics).

The provider caches discovered models for 6 hours in
`vibe-agent-catalog.json` under the OpenCode config directory
(`OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`, else
`~/.config/opencode`). The cache key includes the resolved `vibe-acp` binary
path and mtime, the Vibe `config.toml` path and mtime when present, and the
cache schema version, so a model edit in `config.toml` or a `vibe-acp` upgrade
marks stale entries automatically. A valid stale cache entry is still served
immediately at startup while one deduplicated background probe refreshes the
cache file atomically, so startup never blocks on a slow `vibe-acp` cold start;
only a missing cache or an explicit refresh awaits discovery. To rebuild
immediately, run `npx vibe-acp-client --refresh-catalog` (which removes the
cache file) or start OpenCode with `VIBE_REFRESH_CATALOG=1`.

## Troubleshooting

Start with [docs/troubleshooting.md](docs/troubleshooting.md): harness discovery,
`initialize` failures, `-32000` auth, orphaned processes, prompt idle timeouts,
unanswered question forms, permission prompts, non-TTY use, Windows notes and log
locations. Common entries:

- `vibe-acp` not found -> install the official CLI in the environment that runs
  OpenCode, or pass `--vibe-acp <path>` / set `VIBE_ACP_CLIENT_VIBE_ACP`.
- Provider `vibe-agent` never appears on Windows or WSL -> verify you are using
  the runtime's own npm install or source build; see the Windows notes.
- Model list is stale after editing `config.toml` or upgrading `vibe-acp` ->
  the cache key normally invalidates automatically; run
  `npx vibe-acp-client --refresh-catalog` to rebuild immediately.
- Unpinned npm plugin stays on an old version -> this is expected until you run
  `opencode plugin update opencode-vibe-provider`; see
  [Upgrading opencode-vibe-provider](#upgrading-opencode-vibe-provider).

## Platforms

| Platform | Status |
|---|---|
| Linux (CI, ubuntu-latest, Node 22.24.0) | full root and provider suites on every push: build, typecheck, lint, mandate audit, unit, fake-agent integration, packed smoke |
| Windows (CI, windows-latest, Node 22.24.0) | root process unit tests and provider unit tests |
| Windows native | manual QA recorded in `docs/qa/final-qa-report.md` (December 2026); not re-run by this pipeline |
| WSL | manual QA recorded in `docs/qa/final-qa-report.md` (December 2026); not re-run by this pipeline |
| macOS | not run; platform-parameterised unit tests cover path logic |

Windows process teardown uses `taskkill /T /F` instead of POSIX signals, and the
npm `.cmd` shim is needed for a global install; without one, invoke
`node dist/cli/main.js` explicitly.

## Security limits

- Subprocess lifecycle with a bounded shutdown ladder and process-group kill; no
  orphaned agents.
- Filesystem and terminal requests are confined to the project root
  (symlink-safe) with read/write byte caps when a consumer enables those
  handlers.
- Permissions default to ask; dangerous or session-wide grants are never
  auto-approved; timeouts deny. In the provider, OpenCode's permission rules
  answer instead, and by default they allow most actions without a prompt. See
  [how to get prompts](docs/troubleshooting.md#no-permission-prompt-appears).
- Credentials are never read, copied or logged; the child gets an allowlisted
  environment.
- No network server, no direct Mistral API, no shell string execution. Spawns
  use an argument array with `shell: false`.
- Vibe's own builtin tools are **not** sandboxed by this client or by the
  provider: in Vibe local mode they run inside the Vibe process, outside the ACP
  handlers. Never treat a provider session as a sandbox.
- Enforced by the dependency allowlist, ESLint rules and `npm run
  audit:mandate`.

Model and boundary: [SECURITY.md](SECURITY.md).

## Uninstall

For an npm plugin install, back up the global OpenCode configuration and remove
only the `opencode-vibe-provider` entry from its `plugins` array. Keep other
keys and other OpenCode plugins, then restart OpenCode. If you installed the
optional CLI globally, run `npm uninstall -g vibe-acp-client`.

For a source checkout, also remove the local checkout when you no longer need
it:

- POSIX/WSL: `rm -rf /absolute/path/to/vibe-acp-client`
- Windows PowerShell:
  `Remove-Item -Recurse -Force C:\path\to\vibe-acp-client`

This leaves Vibe credentials and configuration (`~/.vibe` and the OS keyring)
and other OpenCode plugins untouched. If you also want to remove the client's
own config and logs, delete its platform config directory listed under
[Configuration](#configuration).

## CLI reference (diagnostic)

```
vibe-acp-client [projectDir] [options]

  projectDir            Project directory (default: current directory).
  --check               Non-billable diagnostic: discover vibe-acp, complete
                        initialize, print protocol version, agent info and
                        capabilities, then shut down. Bounded by the config
                        `startupTimeoutMs` (default 45 s).
  --refresh-catalog     Remove the provider's vibe-agent-catalog.json so the
                        next activation rediscovers models immediately.
                        Cannot be combined with --check.
  --vibe-acp <path>     Harness executable (or VIBE_ACP_CLIENT_VIBE_ACP).
  -- <args...>          Append the remaining argv to the agent, verbatim.
  -h, --help            Show help and exit.
  -V, --version         Show the version and exit.
```

Executable precedence: `--vibe-acp` > `VIBE_ACP_CLIENT_VIBE_ACP` > config
`exePath` > `PATH` > known install locations.

Exit codes: `0` success or diagnostic ok; `1` runtime or diagnostic failure
(`--check` reports a missing harness as `1`); `2` usage or configuration error;
`3` not installed (a missing `vibe-acp` surfaced through the facade, or missing
build output in the `bin/` launcher).

There is no interactive mode: invoking the binary without `--check` or
`--refresh-catalog` is a usage error (exit `2`). Interactive Vibe sessions are the provider plugin's job.
`node bin/vibe-acp-client.js --check` works as an alternative entry, and
`npm link` / `npm i -g .` work after `npm run build` because the compiled entry
keeps its shebang. The npm package exposes the single `vibe-acp-client` bin.

## Development

```sh
npm run build && npm run typecheck && npm run lint && npm run unit && npm run integration
npm run audit:mandate
```

Every development step and regression test runs against the deterministic fake
agent in `tests/fake-agent/` (no network, no credentials, no model). The real
harness is used only for `--check` or an interactive session the user explicitly
authorized. Scripts, project layout and workflow:
[docs/development.md](docs/development.md); design and module contracts:
[docs/architecture.md](docs/architecture.md); protocol behavior:
[docs/acp-compatibility.md](docs/acp-compatibility.md). Scenarios and
environment variables for the fake agent:
[tests/fake-agent/README.md](tests/fake-agent/README.md).

## License

The root package, the shared facade and the CLI are MIT licensed; see
[LICENSE](LICENSE). Supplementary attribution is in [NOTICE](NOTICE). Parts of
the provider plugin are adapted from PVLPM/opencode-vibe-agent under MIT; the
provider ships its own [LICENSE](opencode-vibe-provider/LICENSE) and
[NOTICE](opencode-vibe-provider/NOTICE).

Release notes: [CHANGELOG.md](CHANGELOG.md). Development guidelines:
[CONTRIBUTING.md](CONTRIBUTING.md).
