# Live verification harness (real vibe-acp)

`tests/live/` drives the **real** Mistral Vibe harness (`vibe-acp`) through this
client's own production modules. It is not part of `npm test`: every run needs
an installed, authenticated `vibe-acp`, and phases 2, 3 and 4 each
spend model quota (phase 4 runs on Windows only).

```sh
node tests/live/live-verify.mjs --phase <1|2|3|4> [--vibe-acp <path>]
```

- `--vibe-acp` wins over `VIBE_ACP_CLIENT_VIBE_ACP`; without either, the
  client's normal discovery runs (PATH, then the known install locations).
- Evidence for each phase is the `live-phase<N>.json` record (pre-v0.2.0 runs
  are archived at tag `archive/process-docs-pre-v0.2.0`); a PASS/FAIL line is
  printed per step.
- Exit codes: `0` every asserted step passed, `1` a step failed, `2` usage
  error or an uncaught harness failure.

## What it exercises

The harness composes the production modules directly, in the same order the
facade (`src/vibe/index.ts`) wires them: `ProcessManager` (discovery, spawn,
shutdown ladder), `AcpClient` (initialize, NDJSON transport, reverse-request
router), `SessionManager` (new/load/list/close/prompt/cancel), `StateStore`
(reducer) and `PermissionManager` (policy, answer path, cancel-all). It does
not use the facade because live verification also needs taps the facade
keeps private:

- a wrapper around the fs and terminal handlers (records every reverse request,
  its path/cwd and its result);
- a wrapper around `client.request` / `client.notify` (JSON-RPC wire log);
- a raw `session/update` recorder (variant tags and counts);
- a harness permission policy that auto-answers `session/request_permission`.

TypeScript sources are loaded through `tests/integration/helpers/ts-loader.mjs`
(the same trick as `tests/integration/helpers/client-runner.mjs`), so no build
step is required: `live-verify.mjs` registers the loader itself and then
imports the `src/` modules dynamically.

## Phases

| Phase | Billable | What it does | Passes when |
|---|---|---|---|
| 1 | no | discovery + spawn, `initialize` (protocol version, agent info, capabilities), `session/new`, `session/list`, `session/load` with replay capture, `session/close`, close again on an agent-forgotten session, `session/cancel` on a closed id, variant inventory, graceful shutdown | handshake is ACP v1, load replay is routed into the store, the second close resolves although the agent answers `-32602` (D1), the client survives the cancel of an unknown session, and the vibe-acp pid is gone after the shutdown ladder |
| 2 | yes (one prompt) | disposable project with `hello.txt` = `hello world\n`; asks the model to edit it to `goodbye world` and run `node -e "console.log(42)"`; every permission request is auto-answered with `allow_once` (or the narrowest offered allow option) | `end_turn` (or a recorded `refusal`), file content changed in place, terminal exit code 0 with `42` in the output **when the model chose ACP `terminal/*`**; a run where vibe satisfied the command with its own local builtin tools (`terminalCreates=0`, agent log shows `file_system.bash`) scores step 4 as a pass with `acpTerminalUsed=false`, because the ACP terminal path is covered by the fake-agent integration tests. Every fs/terminal/diff path inside the temp root, one prompt only, no orphan after shutdown |
| 3 | yes (one prompt) | disposable project; asks for a long-running terminal command (`node -e "setInterval(()=>{},1000)"`), waits until `terminal/create` (or an `execute` tool call) is observed, then calls `session.cancel()` | prompt settles `cancelled`, pending permissions are answered `cancelled` by the cancel hook, the terminal child dies (after cancel or at the latest by the client's `releaseAll`), the store has `lastStopReason=cancelled` and no streaming tail, no orphan after shutdown |
| 4 | yes (one prompt, Windows only) | a child `phase4-runner.mjs` starts a session and writes `{clientPid, vibePid, stage:"session"}` to a pid file immediately; it then asks for a long-running command, writes `{clientPid, vibePid, stage:"parked", terminalObserved, terminalPid, children}` once that command is observed, and parks. The parent kills the **client** with `taskkill /PID <pid> /F` (no `/T`), observes what survives after 10 s, and always reaps the runner with `/T /F` | the runner reported numeric `clientPid` and `vibePid` (`terminalPid`/`children` are informational), `vibe-acp` was alive before the kill and gone 10 s after it, the terminal/child outcome is recorded, and no runner or vibe process is left behind. On non-Windows hosts the phase prints `SKIP: phase 4 requires win32` and exits 0 |

Phase 4 exists to answer a question, not to enforce a policy: our
`process.on("exit")` guards cannot run after a hard kill, so the test records whether
vibe-acp's stdin-EOF exit is enough and whether the command process survives.
It does not change `src/`.

### Phase 4 flow (Windows)

Phase 4 asks one question: after the client process is killed abruptly (no exit
hooks at all), does `vibe-acp` exit on stdin EOF, and what happens to the
command it is running?

1. The parent spawns `tests/live/phase4-runner.mjs <tempDir> <pidFile> [vibe-acp]`
   with piped stdio; the temp dir is the disposable project.
2. The runner connects, calls `session/new`, and writes
   `{clientPid, vibePid, stage: "session"}` to the pid file **immediately**, so
   the parent can never read a null pid file (a null file was the phase-4
   failure recorded in the archived `live-phase4.json`).
3. The runner sends the phase-3 prompt and watches the store for a tool call
   with `toolKind: "execute"` (or a `terminal/create` record) for up to 90 s -
   the same signal phase 3 uses - then rewrites the file as
   `{clientPid, vibePid, stage: "parked", terminalObserved, terminalPid,
   children}` and parks with an interval.
4. The parent waits up to 180 s for the `parked` stage (it also stops early on
   an `error` record or a runner that exited). It then records `aliveBefore` for
   the client, `vibe-acp` and every child of `vibe-acp`, runs
   `taskkill /PID <clientPid> /F` (no `/T`), waits 10 s, and records
   `aliveAfter` for the same pids.
5. The parent always reaps the runner in `finally` with
   `taskkill /PID <runner> /T /F`, plus a best-effort `/T /F` of any recorded
   vibe/terminal/child pid that is still alive. A null pid file, a timeout or a
   thrown error therefore cannot orphan a parked runner and its `vibe-acp` on
   the host.

ACP `terminal/*` is **not** expected here: live finding F2 showed that
`vibe-acp 3.1.2` in local mode runs the command through its own builtin bash
tool and never sends `terminal/create`. The `children[]` list (from
`Get-CimInstance Win32_Process` filtered by parent pid, via
`listChildProcessesWin32()` in `tests/live/lib/harness.mjs`) is therefore vibe's
**own** processes, and `terminalPid` is informational only. The ACP terminal
path stays covered by the fake-agent integration tests; phase 4 asserts process
behavior, not terminal plumbing.

## Safety rules

- **No credential access.** The harness never reads the Vibe home directory,
  dotenv files, keyrings or any auth material. It spawns `vibe-acp` with the
  production env allowlist (no overrides at all) and relies on the harness's own
  authentication. If vibe is not authenticated, `session/new` fails with the
  normal auth error and the phase fails.
- **Disposable directories.** Every phase creates `live-phaseN-*` in the OS temp
  directory, asserts all reverse-request paths stay inside it, and removes it afterwards.
  Nothing in the repository or in the user's projects is touched.
- **One prompt per billable phase.** `live-verify.mjs` wraps
  `SessionManager.prompt` and rejects any second prompt. Phase 1 additionally
  wraps both `SessionManager.prompt` and `AcpClient.request` to throw on
  `session/prompt`, so the non-billable phase cannot spend quota even if its
  logic regresses.
- **Explicit authorization.** Phases 2, 3 and 4 each send a real model turn;
  run them only when that spend is authorized (they also need a working model login).
- **Deterministic cleanup.** Every phase runs the production teardown order
  (permissions cancel-all -> session shutdown -> ACP close -> process shutdown
  ladder -> `killAllSync`), installs `installExitGuards` on SIGINT/SIGTERM/
  SIGHUP/exit, then asserts the vibe-acp pid (and, in phase 3, every terminal
  child pid) is dead with `kill(pid, 0)` returning ESRCH.

## Running on Windows

Use PowerShell or `cmd.exe` from the repository root:

```bat
node tests\live\live-verify.mjs --phase 1 --vibe-acp C:\Users\<you>\AppData\Local\Programs\vibe\vibe-acp.exe
node tests\live\live-verify.mjs --phase 2
node tests\live\live-verify.mjs --phase 4
```

Notes for Windows:

- Discovery also checks `%LOCALAPPDATA%\Programs\vibe`,
  `%LOCALAPPDATA%\uv\tools\vibe\Scripts` and `%USERPROFILE%\.local\bin`, so
  `--vibe-acp` is only needed for a custom install.
- Phase 3's terminal-pid assertion needs `/proc`; on Windows the harness records
  the terminal pid from the reverse-request tap and reports it, and the strict
  death check is phase 4's job.
- Phase 4 uses `taskkill` and `tasklist` (both ship with Windows) plus
  `powershell -NoProfile -NonInteractive` for the `Get-CimInstance Win32_Process`
  child scan. It kills the client without `/T`, waits 10 s, records each pid as
  alive or dead, and then always reaps the parked runner with `/T /F`. If
  `powershell` is unavailable the child scan reports
  `childScan.ok: false`; that is informational only and does not fail the phase.

## Reading the evidence

The `live-phase<N>.json` evidence record contains: the discovery record (probes,
source), the initialize ledger (protocol version, agent info, capabilities,
supported features), the wire log (method, ok/error code), raw `session/update`
variant counts, a store snapshot (segments, diffs, tool calls, commands, usage),
the reverse-request records, permission requests with their offered option ids
and the harness answer, the shutdown report and per-step results.

Live findings observed against `vibe-acp 3.1.2` (recorded, not defects in this
client):

- `session/list` indexes persisted session logs, so a session created and never
  prompted is absent from the list. Phase 1 asserts the list round-trip and the
  mapping instead, and records the absence as finding `F1`.
- `usage_update` and `available_commands_update` do arrive after `session/new`
  without any prompt; `config_option_update` does not (it needs a config
  change), and the new-session response already carries modes and config
  options.
- `session/close` of an agent-forgotten session answers `-32602`; returning
  `success` there is the D1 idempotency fix in `SessionManager.close`.
- `session/cancel` on an unknown session logs `SessionNotFound` on the agent's
  stderr and produces no JSON-RPC response (it is a notification); the
  connection stays usable.
- The model is not required to use ACP `terminal/*`: on the phase 2 prompt,
  `vibe-acp 3.1.2` ran the command through its own local builtin tools
  (`terminalCreates=0`, agent log `file_system.bash`). Phase 2 therefore scores
  step 4 as a pass with `acpTerminalUsed=false` when no `terminal/create` was
  observed; the ACP terminal handlers remain verified by the fake-agent
  integration tests. This is finding `F2` in
  the archived real-vibe compatibility audit.
- Phase 4 originally waited for a `terminal/create` reverse request before
  writing its pid file. Because of F2 that request never arrives, so the runner
  timed out after 180 s with `terminalPid: null` and the parent's pid-file wait
  raced it to `pids: null`, then skipped its kill block and left the parked
  runner (and its `vibe-acp`) behind. The flow above is corrected: detect the
  `execute` tool call like phase 3, write the pids before the prompt, treat
  `terminalPid`/`children` as informational, and reap the runner
  unconditionally. A Windows rerun is still pending, so the committed
  `live-phase4.json` is the linux `SKIP` record.
- After `session/cancel`, vibe keeps flushing trailing `session/update`
  notifications (text, `usage_update`, `tool_call_update`). The store closes the
  cancelled turn so those updates cannot reopen a streaming tail
  (fix for the archived phase-3 live record step 5, commit d18b70b); the next
  prompt reopens it through `StateStore.beginTurn()`.

The committed evidence files are the original runs, not reruns:

- `live-phase2.json` records step 4 as `pass: false` (and the phase as
  `pass: false`) because the model used vibe's local builtin tools. d18b70b made
  that step informational when `acpTerminalUsed=false`; the quota was not spent
  again, so the file was not regenerated.
- `live-phase3.json` records step 5 as `pass: false` (the reopened tail) and the
  phase as `pass: false`. The fix and its regression tests are in d18b70b; a
  live rerun is still pending.
- `live-phase4.json` is the linux `SKIP` record. Run
  `node tests/live/live-verify.mjs --phase 4` on a Windows host to produce the
  real result. The first real win32 attempt failed step 1 on the
  `terminal/create` wait (F2, see the finding above); that run is not the
  committed file and is not evidence for the corrected flow.

Reading phase-4 evidence: `pids` (the last pid file: `stage`,
`terminalObserved`, `terminalPid`, `children`), `childrenScan` (the live
`Get-CimInstance` scan taken just before the kill), `aliveBefore`/`aliveAfter`
(client, vibe, terminal and one entry per child), `outcome`
(`clientExited`, `vibeExited`, `terminalExited`, `childrenSurvived`), and
`reap` (what the parent killed in `finally` and what survived it).
