# Troubleshooting

Failure paths of vibe-acp-client and what to do about them. All commands
are safe: none of them sends a model prompt except starting an interactive
session, and `--check` never does.

## First response to any failure

```sh
node dist/cli/main.js --version
node dist/cli/main.js --check
```

`--check` prints the discovery result, executable path, negotiated protocol
version, agent info, capabilities and, on failure, the agent's last stderr
lines. Exit code 0 means the handshake worked; 1 means a runtime or diagnostic
failure (`--check` uses 1 for a missing harness); 2 means a usage/config error;
3 means the build output is missing when invoked through the `bin/` launcher
(run `npm run build` first).

## vibe-acp not found

Symptom (exit 1):

```
vibe-acp not found on linux.
searched: /usr/local/bin, /usr/bin, ...
Install the official Mistral Vibe CLI:
  uv tool install mistral-vibe
  see https://docs.mistral.ai/vibe/code/cli/install-setup
Alternatively pass --vibe-acp <path> (or set VIBE_ACP_CLIENT_VIBE_ACP).
```

Fixes, in order:

1. Install the official CLI: `uv tool install mistral-vibe`, then authenticate
   per https://docs.mistral.ai/vibe/code/cli/install-setup. Put `vibe-acp` on
   `PATH` (`uv tool` does this).
2. Point the client at an explicit binary:
   `node dist/cli/main.js --check --vibe-acp /full/path/to/vibe-acp`
   or set `VIBE_ACP_CLIENT_VIBE_ACP=/full/path/to/vibe-acp`.
3. Set `exePath` in `config.json` if you want it persistent.

Discovery order: `--vibe-acp` > `VIBE_ACP_CLIENT_VIBE_ACP` > config
`exePath` > `PATH` > known install locations. If the file exists but is not
executable, `--check` lists it under "exists but is not executable"; fix the
mode (`chmod +x`) or reinstall.

## ACP initialize fails or protocol mismatch

Symptoms: exit 1 with `--check failed: ...`, `ACP initialize timed out after
45000ms`, `agent process exited ...`, or `agent requires ACP protocol vN`.

- Wrong executable: the path may point at `vibe` (the CLI) or a wrapper that
  prints text on stdout. Use the `vibe-acp` binary; the ACP channel must be
  JSON-RPC only.
- Version mismatch: this client supports ACP v1 only. An agent answering v2 or
  another version is closed deliberately. Install a v1-compatible harness.
- Handshake timeout: `--check` is bounded by `startupTimeoutMs` from the
  client's `config.json` (default 45 s). The provider and facade bound the full
  spawn plus `initialize` handshake with their own `startupTimeoutMs` (default
  45 s, configurable as a plugin option or `vibe-agent.json` key) and kill the
  hung child process tree on expiry. Windows cold starts of
  `vibe-acp.exe` can take 20-25 s, which is why the default is 45 s; if a
  loaded machine still exceeds it, retry or raise `startupTimeoutMs`, then
  check the agent's own logs.
- Crash during initialize: `--check` prints the agent's last 10 stderr lines.
  Use them; they usually name a missing runtime dependency or a broken install.
- Non-JSON stdout: treated as a fatal protocol error by design. The harness must
  not print banners to stdout.

The full client log is at `<configDir>/logs/app.log` (see "Where logs live").

## Auth missing (-32000)

Symptom: the session fails with a message like `Missing API key for ... provider`
and the client shows an instruction to run the official Vibe CLI setup.

- Authenticate with the official CLI: `vibe --setup` (or `vibe-acp --setup`),
  then follow https://docs.mistral.ai/vibe/code/cli/install-setup for the
  provider-specific flow. The client's auth error points at `vibe --setup`.
- `--check` reports advertised `authMethods` but deliberately does not
  authenticate and does not read any credential.
- This client never reads Vibe's credentials, `~/.vibe/.env`, a keyring or
  environment secrets, and never logs them. If you set `MISTRAL_API_KEY` yourself, the child
  process can inherit it only if you explicitly configure that; the client does
  not read, copy or print it.
- If auth succeeds in the CLI but not here, confirm the client is not being run
  with a different `HOME` (for example inside a container or a sandbox), since
  Vibe stores its auth under the user's home.
- `VIBE_HOME` must be set for the process that starts the client (for the
  provider, the OpenCode service), and must be an absolute path or start with
  `~/`. A relative value is ignored and `~/.vibe` is used.

## Agent crash or unexpected disconnect

Symptoms: the UI shows the connection as failed; the prompt ends with an error;
`agent process exited (code 1, signal null)` appears in the log.

1. Check the client log: `<configDir>/logs/app.log` and `app.log.1`.
2. Run `--check`; it prints the stderr tail on failure.
3. Check Vibe's own logs: `~/.vibe/logs/vibe.log` (and `vibe-rs.log` if
   present). ACP message transcripts exist only when Vibe logging is enabled.
4. Re-run with the same project directory and a minimal prompt to see whether
   the crash is project-specific.
5. A crash is surfaced, not hidden: pending requests are rejected, terminals are
   released and the child is reaped. If the process survives, see below.

## Orphaned processes

The client uses a bounded ladder: close the agent's stdin, wait, SIGTERM the
process group, wait, SIGKILL the group, then sweep. On Windows it uses
`taskkill /pid <pid> /T /F`.

If a `vibe-acp` process survives after the client exits:

- Linux/macOS: `pgrep -af vibe-acp`, then `kill -TERM <pid>` and, if needed,
  `kill -KILL <pid>`. A leftover usually means the process changed its process
  group; report it with the log.
- Windows: `taskkill /PID <pid> /T /F`.
- Check that you are not running two clients against the same project (each
  spawns its own agent).
- `SIGINT`/`SIGTERM`/`SIGHUP` and uncaught exceptions route through the same
  shutdown; if the terminal itself was killed hard (`SIGKILL`), the OS closes
  the stdin pipe and the harness should exit on EOF.

## Long prompts and the prompt idle timeout

Symptom: a long turn fails with `ACP request session/prompt timed out after
<N>ms of inactivity (session ...)`, even though the agent was visibly
streaming. `session/prompt` is not under the fixed 120 s request timeout:
it fails only after `promptIdleTimeoutMs` (default 300 s) with **no**
`session/update` for that session - ongoing chunks, thoughts, tool calls
and usage updates reset the window, so long streaming turns are unbounded.

- On expiry the client sends `session/cancel` and rejects the turn; the
  provider then applies its usual poison/re-seed recovery on the next turn.
- Raise the window with `promptIdleTimeoutMs`, as a provider plugin option or
  in `vibe-agent.json`. The same key in the client `config.json` is accepted
  but has no effect, because the CLI never sends a prompt. A prompt that
  goes silent because the agent is waiting on a permission answer counts
  the reverse request as activity at arrival; silence beyond the window
  after that still cancels the turn (by design - a stalled agent must not
  hang the session).

## Vibe asks a question but no question UI appears

Symptom: the turn shows a running `ui.ask_user_question` tool call, the
chat text says the agent needs your answer, but no question form/dock
appears in the GUI/TUI. This is the F13 upstream gap, present before
OpenCode 2.7.0 (checked on 2.5.1, 2.6.6 and 2.6.7); upgrading OpenCode to
2.7.0 or later fixes the live rendering. On older versions, forms created
through the plugin API are broadcast without the location
tag location-scoped clients subscribe to, so they don't pop up live
(they render when you reopen/refresh the session; answers submitted
then still resolve the elicitation if inside the grace window).

- The bridge cancels an unanswered form after 120 s (`elicitationUnseenGraceMs`
  plugin option / `vibe-agent.json` key) and resolves the elicitation as
  cancelled; Vibe then continues and restates the question in ordinary
  chat. Answer there instead of waiting for a form.
- Workaround: reopening the session inside the grace window renders the
  pending form (list hydration) and answering there resolves it normally.
- Before 2.7.0, live rendering needs a *registered* service
  (`opencode serve --service`, the embedded TUI backend, or the
  desktop-managed service): the bridge discovers it
  loopback+PID-verified and its forms pop up live. A plain
  `opencode serve` never registers, so the bridge falls back to the
  plugin surface above. Force either path with `elicitationTransport`.
- Native OpenCode `question` tool prompts are unaffected (created with
  location context server-side).

## Permission prompt stuck

In the provider plugin, prompts surface in OpenCode's permission UI; the
standalone `--check` has no interactive listener and requests are denied
immediately. For provider sessions:

- A prompt appears only when an OpenCode rule says `ask` (see the next section).
  It stays visible until you answer.
- The manager denies after 5 minutes (`DEFAULT_PERMISSION_TIMEOUT_MS`) and the
  agent receives `cancelled`, which Vibe treats as deny. You can also cancel the
  whole turn with Esc, which sends `session/cancel` and answers every pending
  request as cancelled.
- The client never approves a dangerous request (execute/edit/write/delete/move,
  or any session-wide or permanent grant) on its own. In OpenCode, an `allow`
  rule does grant one, a single call at a time.
- If a prompt appears stuck after a cancel, check that the turn actually ended
  in the log; a lost connection also answers pending requests as cancelled.
- If the consumer is running without an interactive listener (headless), requests are
  denied immediately rather than left hanging.

## No permission prompt appears

Two sets of rules apply before the provider shows a prompt:

1. **Vibe decides whether to ask.** Calls its approval policy allows run without
   asking anyone. With `default_approval_policy = "smart-approve"`, which an
   organization can set for its members, Vibe runs the calls it judges safe, such
   as creating a file in the project. It still asks for protected files such as
   `.envrc`. The provider cannot change this.
2. **OpenCode decides what to do when Vibe asks.** Its
   [default policy](https://opencode.ai/docs/permissions/) allows everything
   except reading `.env` files, so the request is granted with no prompt.

To be asked about file changes and commands, add `ask` rules to `opencode.json`:

```json
{
  "permissions": [
    { "action": "edit", "resource": "*", "effect": "ask" },
    { "action": "shell", "resource": "*", "effect": "ask" }
  ]
}
```

Vibe models then prompt only for the calls Vibe asks about. The rules apply to
your other models too, which will prompt for every edit and command.

## Model catalogue cache and explicit refresh

The provider caches discovered models for 6 hours in
`vibe-agent-catalog.json` under the OpenCode config directory
(`OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`, else
`~/.config/opencode`). The cache key includes the resolved `vibe-acp` binary
path and mtime, the Vibe `config.toml` path and mtime when present, and the
cache schema version. A fresh cache hit with the same fingerprint skips the
discovery session; changing `config.toml` (for example adding a `[[models]]`
entry) or upgrading `vibe-acp` changes the key and marks the entry stale
automatically. A valid stale entry is still served immediately at startup while
one deduplicated background probe refreshes the cache file atomically (skipped
within a few seconds of the last cache write), so startup never waits on a slow
`vibe-acp` cold start. The next OpenCode start picks up the refreshed models;
placeholder results are never cached.

If the model picker still looks stale (or after changing Vibe files outside
normal editing), rebuild the cache explicitly:

```sh
npx vibe-acp-client --refresh-catalog
```

The command removes `vibe-agent-catalog.json` and reports its path; the next
provider activation rediscovers and rewrites it. You can also start OpenCode
with `VIBE_REFRESH_CATALOG=1` to bypass and rewrite the cache on that
activation. Placeholder results (runtime missing or outdated) are never
cached. If the provider itself never loads, see the next section.

### `No plugins were active ... after 5s`

OpenCode 2.7.0 and later print this from `opencode models` (exit 1) when no
plugin finishes loading within 5 seconds. Earlier versions printed a list
without the `vibe-agent` models instead. It is expected once when there is no
catalogue cache yet (first run, or after `--refresh-catalog`): activation waits
for one `vibe-acp` cold start plus discovery, typically 10-20 seconds, longer on
a loaded machine. Discovery continues in the OpenCode service, so wait and run
the command again.

If it keeps returning, check whether `opencode models` later lists
`vibe-agent/vibe-outdated` or `vibe-agent/vibe-not-installed`. Those results are
never cached, so every activation repeats the wait until Vibe is upgraded or
installed.

## Upgrading opencode-vibe-provider

The normal update commands are in
[README.md](../README.md#upgrading-opencode-vibe-provider). This section covers
what to do when they do not work.

### `Plugin is not configured`

`opencode plugin update` prints this on a freshly started service even when the
configuration is correct, because the service has not loaded a project directory
yet. `opencode plugin list` prints `No plugins found` for the same reason. Run
`opencode models`, wait until `opencode plugin list` shows the plugin, then run
the update again.

### Restarting a service that systemd runs

An update needs no restart. If you restart for another reason and a systemd user
unit runs `opencode serve --service`, restart the unit (replace
`opencode.service` with your unit name):

```sh
systemctl --user restart opencode.service
```

`opencode service restart` starts the replacement outside the unit, and systemd
then keeps failing to start its own copy. To recover, run
`opencode service stop`; a unit with `Restart=always` takes over again after its
restart delay.

### Reinstalling the plugin from an empty cache

Use this only if `opencode plugin update` keeps failing. Close OpenCode Desktop,
then stop the service, delete the cached plugin and load it again:

```sh
# WSL / Linux / macOS
opencode service stop
rm -rf ~/.cache/opencode/npm/opencode-vibe-provider@latest
opencode models
```

```powershell
# Windows PowerShell
opencode service stop
Remove-Item -Recurse -Force "$env:USERPROFILE\.cache\opencode\npm\opencode-vibe-provider@latest"
opencode models
```

If systemd runs the service, use `systemctl --user stop opencode.service` before
deleting and `systemctl --user start opencode.service` before `opencode models`.
The first `opencode models` can print `No plugins were active` while the package
installs; repeat `opencode plugin list` until the plugin appears. Do not use
`pkill -f opencode`: it matches every process with `opencode` in its command line.

`opencode plugin list` shows the version in use. To see which versions are cached
(older ones stay on disk after an update):

```sh
# WSL / Linux / macOS
grep -H '"version"' ~/.cache/opencode/npm/opencode-vibe-provider*/*/node_modules/opencode-vibe-provider/package.json
```

```powershell
# Windows PowerShell
Get-ChildItem "$env:USERPROFILE\.cache\opencode\npm\opencode-vibe-provider*\*\node_modules\opencode-vibe-provider\package.json" |
  Select-String '"version"'
```

After upgrading, the catalogue cache invalidates automatically when the
schema version, `vibe-acp` binary, or `config.toml` changes; use
`npx vibe-acp-client --refresh-catalog` if you want to force a fresh model
discovery immediately.

## Non-TTY mode (pipes, CI)

The standalone binary is diagnostic-only. `--check` needs no TTY: it spawns
the harness, runs the handshake over pipes, prints its report, and exits.
There is no interactive mode to fall back to, and nothing reads a prompt
from stdin.

- For automation, use `--check` (handshake only) or drive the ACP layer from
  tests against the fake agent.
- Interactive sessions are the `opencode-vibe-provider` plugin's job, inside
  OpenCode (desktop app, TUI, or `opencode serve`); terminal raw-mode
  limitations there are OpenCode's concern, not this CLI's.

## Windows notes

- Config: `%APPDATA%\vibe-acp-client` (override with an absolute
  `VIBE_ACP_CLIENT_CONFIG_DIR`).
- Process teardown: POSIX signals do not exist; the client runs
  `taskkill /pid <pid> /T /F` with an argument array.
- The build output `dist/cli/main.js` keeps its shebang, so `npm link` /
  `npm i -g .` work on POSIX too; on Windows use the `vibe-acp-client`
  npm shim.
- The standalone Ink TUI was removed on 2026-12-12 (send keys, plain/ink
  renderer selection and `tuiMode` no longer exist; a legacy `tuiMode` config
  key is accepted and ignored). Interactive Vibe sessions are the
  `opencode-vibe-provider` plugin's job; the standalone binary is the
  `--check` diagnostic only.
- WSL is Linux: use the Linux install instructions and the Linux config path.
  A harness installed in Windows is not visible to a WSL client unless the path
  is explicit and executable from WSL.
- The OpenCode provider plugin on Windows (`opencode-vibe-provider`):
  its `node_modules/vibe-acp-client` must be resolvable by Windows Node/Bun.
  The provider depends on `vibe-acp-client@^0.5.12` from the npm registry, so a
  clean `npm ci` installs a real package copy. If a tree predates that rule or
  was created from WSL with an old `file:..` link, Windows may log
  `failed to load plugin` / `Cannot find package 'vibe-acp-client'` and
  provider `vibe-agent` never appears (a catalogue cache under
  `.config/opencode` does not prove the Windows loader worked; it may have
  been written from the WSL side). Delete the provider's stale
  `node_modules/vibe-acp-client` link or copy and re-run `npm ci`, or for a
  source checkout run `npm run setup` with the Windows Node/npm runtime (it
  installs the freshly packed local root tarball over the registry copy as a
  real package directory). If you must replace an old link manually, an
  absolute junction is also followed by WSL:
  `mklink /J <plugin>\node_modules\vibe-acp-client C:\path\to\vibe-acp-client`.
  Restart the OpenCode desktop app/serve afterwards.
- If `--check` output looks garbled, check whether a wrapper is injecting text
  on stdout: the ACP channel must carry NDJSON only, and `--check` prints
  plain text lines.

## Where logs live

The client writes one file, never stdout:

- Linux: `$XDG_CONFIG_HOME/vibe-acp-client/logs/app.log` (default
  `~/.config/vibe-acp-client/logs/app.log`)
- macOS: `~/Library/Application Support/vibe-acp-client/logs/app.log`
- Windows: `%APPDATA%\vibe-acp-client\logs\app.log`

`VIBE_ACP_CLIENT_CONFIG_DIR` relocates the whole tree (absolute path, never
inside `~/.vibe`). The file is mode 0600, rotated once at 1 MiB to `app.log.1`,
and every record passes through the secret redactor. The ACP protocol stream is
separate and never logged to stdout.

Vibe keeps its own state and logs under `~/.vibe`; inspect those for
harness-side failures. The client does not read or write that directory.

Fake-agent runs write only where you point them: `FAKE_AGENT_LOG` and
`FAKE_AGENT_EVENTS`.

## Configuration errors (exit 2)

`config.json` is parsed with a strict schema: unknown keys, wrong types or an
invalid `logLevel` / `permissionPolicy` fail closed with the offending field
path. Fix the file or delete it to fall back to defaults. `exePath` must be
non-empty; `extraArgs` is an array of strings; timeouts are positive integers.
(The removed renderer's legacy `tuiMode` and `theme` keys are accepted and
ignored.)
