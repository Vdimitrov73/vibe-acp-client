# Fake ACP v1 agent

A deterministic, offline ACP v1 **agent** used by the integration tests. It speaks
newline-delimited JSON-RPC 2.0 over stdio and is built with the official SDK's
agent-side API (`@agentclientprotocol/sdk`, v1 stable root export, `agent()` +
`ndJsonStream`).

- No build step: plain ESM JavaScript, runs directly with Node >= 20.
- No network, no credentials, no LLM. Nothing is written outside the paths named by
  the environment variables below.
- Deterministic: scenario selection is argv-only; the only timing dependence is the
  `cancel` scenario's deliberately slow stream.

```sh
node tests/fake-agent/fake-agent.mjs [--scenario <name>]... [--error-code <n>] [--help]
```

`--scenario` may be repeated or take a comma-separated list. At most one *prompt*
scenario can be selected per process; `auth-required`, `no-caps`, `forget-session`,
`log-requests`, `late-updates`, `perm-during-cancel`, `permission-no-once`,
`init-error` and `model` are additive modifiers. Exit code `2` means a usage error; `--help` prints usage to
stdout and exits `0`.

## Scenarios

| Scenario | Behaviour |
|---|---|
| `default` (implicit) | Advertises `loadSession: true`, `promptCapabilities {image:true, embeddedContext:true, audio:false}`, `sessionCapabilities {list:{}, close:{}, fork:{}}`, `agentInfo {name:"fake-vibe", version:"0.0.0-test"}`, `authMethods [{id:"browser-auth"}]`, `protocolVersion: 1`. One `session/prompt` streams one text chunk then resolves `end_turn`. |
| `auth-required` | Initialize still returns `authMethods [{id:"browser-auth"}]`; `session/new` fails with JSON-RPC `-32000` "Missing API key for test provider." (vibe's unauthenticated shape). `authenticate("browser-auth")` succeeds but does not unlock `session/new`. |
| `stream` | `session/prompt` streams: `agent_thought_chunk`, five `agent_message_chunk` text deltas (same `messageId`), `tool_call` (kind `edit`, id `tc-stream-1`), `tool_call_update` (status `completed`, `content` with a text item and a `diff` item carrying absolute `path`, `oldText`, `newText`), a `plan` update with three entries, a final text chunk, then `end_turn`. |
| `activity` | The 14-step activity wire spec (research/security-testing.md section 3): two `agent_thought_chunk` updates carrying `thought-marker-7f3a9c`, three `agent_message_chunk` deltas on one `messageId`, `tool_call` + two `tool_call_update` updates with `diff` content (the second also carries `sk-testcanary1234567890abcdef` in its content text), `plan` + structured `plan_update` + markdown `plan_update`, two `usage_update` updates, a mid-stream `session/request_permission`, an `execute` `tool_call` pair, a `warning` notice whose description is `token=<canary>` plus an `info` notice, and a final text chunk, then `end_turn`. A denied/cancelled permission resolves `refusal`. On `session/cancel` it stops, optionally emits the `late-updates` tail, and resolves `cancelled`. |
| `storm` | The cumulative-diff flood an edit tool produces: one `tool_call` (`tc-storm-1`, kind `edit`) then 40 `tool_call_update` notifications, each re-sending the whole `src/storm.ts` text as `diff` content; every fourth update re-sends the text on both sides (an unchanged pair). A final `completed` update adds one line, so the last diff is a positive control for the line counts. Records `storm_sent` (`updates`, `unchangedPairs`, `lines`), then one text chunk and `end_turn`. |
| `permission` | During `session/prompt` the agent sends `session/request_permission` with options `allow_once`, `allow_always`, `reject_once`. Selecting an `allow_*` option resolves `end_turn`; selecting `reject_once`, an unknown option, a client error, or `cancelled` resolves `refusal`. |
| `sparse-permission` | Vibe 3.2.7 sparse permission shape: a `tool_call` update carries `_meta.tool_name` (`read_file`) and snake_case `rawInput.file_path` (inside cwd), then `session/request_permission` carries only `toolCallId` with `allow_once` / `reject_once`. Outcomes match `permission`. |
| `fs` | `session/prompt` issues `fs/read_text_file` for `<session cwd>/hello.txt` and `fs/write_text_file` for `<session cwd>/out.txt` (content `written by fake-agent`). Errors from the client are recorded, not fatal. Final text reports `fs read ok: <bool>, fs write ok: <bool>`. |
| `fs-escape` | Issues `fs/read_text_file` for `/etc/passwd` and `<session cwd>/../escape.txt` plus any paths in `FAKE_AGENT_FS_PATHS` (comma separated; useful for symlink-escape tests). Every error is recorded; final text reports `fs escape requests denied: n/m`. |
| `terminal` | Runs the full lifecycle: `terminal/create` (`echo hi`) -> `terminal/output` -> `terminal/wait_for_exit` -> `terminal/release`, then `terminal/create` (`sleep 30`) -> `terminal/kill` -> `terminal/release`. Final text reports the first exit code. Errors are recorded and reported as `terminal unavailable`. |
| `cancel` | Streams one 100 ms-spaced text chunk 50 times (~5 s). On `session/cancel` it stops and resolves the pending prompt with `stopReason: "cancelled"`; without a cancel it ends `end_turn`. |
| `error` | `session/prompt` fails with a JSON-RPC error (`-31001` "Rate limit exceeded for fake provider." by default). |
| `usage-limit` | The first `session/prompt` of a session fails like vibe-acp 3.2.10 on a spent week: code `-31001` with Billing's own sentence and `data.reason: "usage_limit"`, before any update (`usage_limit_refused` event). Later prompts behave like `default`. |
| `usage-limit-midturn` | Like `usage-limit`, but one completed `tool_call` update precedes the refusal: the limit is reached partway through the turn, so a client must not send that prompt again. |
| `crash` | On the first `session/prompt`, streams one text chunk and calls `process.exit(1)` mid-turn. |
| `unknown-update` | Emits one `session/update` with the unknown tag `fake_unknown_update` (with `_meta`), one unknown notification method `x/fake_unknown`, then a normal text chunk and `end_turn`. The v1 stable SDK client drops the unknown update (it logs `Error handling notification ... -32602` on stderr) and delivers the unknown method to its `"*"` fallback; the connection must survive. |
| `conn-loss` | `session/prompt` streams two 100 ms-spaced text chunks, records `conn_loss_simulated`, then destroys stdout and exits `0` without answering the prompt (clean EOF mid-turn, unlike `crash`'s exit `1`). The client must reject with a connection-closed error and keep the two chunks as partial info. |
| `multi-prompt` | `session/prompt` is answerable repeatedly on one session: turn 1 streams `turn one`, turn 2 `turn two` (per-session counter, `multi_prompt_turn` event), each `end_turn`. |
| `prompt-slow-stream` | `session/prompt` streams 6 text chunks 150 ms apart (~900 ms) with one thought chunk mixed in, records `slow_stream_done`, then `end_turn`. Exercises the prompt inactivity timeout: total duration outlives the suite's 500 ms fixed request timeout while activity keeps the idle window reset. |
| `prompt-stall` | Turn 1 streams one chunk then goes silent until `session/cancel`, records `stall_cancelled`, emits two late chunks (`stall_late_sent`), resolves the prompt `cancelled` (late, after the client timed out), and queues a `STALL-RESPONSE-MARKER` notification behind that response (records `stall_response_marker_sent`). Turn 2+ streams `second turn ok` and ends `end_turn`. Exercises idle-timeout cancellation and the turn-closed gate. |
| `elicit` | Mid-prompt sends `elicitation/create` (one required string question, `json`/`yaml` options), records `elicitation_result`, then streams `got answer <value>` on accept or `elicitation not answered, continuing in chat` otherwise, and ends `end_turn`. Mirrors Vibe `ask_user_question` for provider elicitation tests. Combine with `model` for provider discovery. |
| `bridge-question` | Like `bridge`, but calls the bridged host `question` tool with one format question (120 s call budget for a human answer), records `bridge_tools`/`bridge_result`, then streams `bridge-question:<result text>`. Exercises the R15 native-question fallback when ACP elicitation is unavailable. Combine with `model` for provider discovery. |
| `no-caps` | Initialize returns `agentCapabilities {loadSession: false}` (no session capabilities). `session/load` and `session/list` then answer `-32601`; `session/close` still resolves so teardown works. |
| `forget-session` | Additive: `session/close` answers `-32602` "Session not found: <id>" for the live session id, mirroring vibe-acp 3.1.2's `SessionNotFoundError`, to prove the client treats close as idempotent. |
| `log-requests` | Additive: records every dispatched request and notification (see `FAKE_AGENT_LOG`). Without `FAKE_AGENT_LOG` the records go to stderr instead. |
| `late-updates` | Additive with `cancel` or `activity`: after `session/cancel` is observed, sends two more `agent_message_chunk` updates (`late 1`, `late 2`), records `late_updates_sent`, and only then resolves the prompt with `cancelled`. Exercises the client's turn-closed gate (d18b70b) and the post-terminal drop of the activity store. |
| `perm-during-cancel` | Additive with `permission`: while the approval request is pending, polls that session's `cancelled` flag (up to 4 s) and records `permission_cancel_wait`. The prompt waits up to 5 s for the client to answer the pending request (`cancelled`), recording `permission_answer_timeout` if it never does, then resolves `refusal` as usual. |
| `permission-no-once` | Additive with `permission`: the request offers only `allow_always` and `reject_once` (no one-time allow option). A client that only answers with the request's own one-time option must send `cancelled`. |
| `init-error` | Additive: `initialize` answers JSON-RPC `-32603` "initialize refused" instead of the normal result. A client must fail startup before sending `session/new`. |
| `init-refuse-elicitation` | Additive (N7): `initialize` answers `-32602` only when the client advertised `elicitation.form`; the connection stays alive, so a client retries once without the capability. |
| `init-refuse-elicitation-close` | Additive (N7): like `init-refuse-elicitation`, but the connection closes right after the refusal; a client must replace the child (after confirmed teardown), never retry on the dead connection. |
| `init-crash` | Additive (N7): the process exits(1) on `initialize` without answering (transport death, no JSON-RPC code); startup must fail without any retry. |
| `profile-switch` | Additive (N10): at the first prompt of a session, sends an unsolicited `config_option_update` switching the model to `fake-model-b` (`profile_switched` event). A client must drop its model/thinking pin so the next turn re-writes and re-confirms. |
| `retrying` | Additive (N10): at every prompt, sends a `_session/retrying` notification with a dirty payload (control char + 400-char detail) before the scenario behaviour (`retrying_sent` event). A client surfaces one sanitized, capped line mid-turn. |
| `model` | Additive modifier: `session/new` advertises a selectable `model` config option (`fake-model-a` current, `fake-model-b` alternative) and `session/set_config_option` switches it, recording a `set_config_option` event and returning the updated options. Any other config id/value answers `-32602`. Combine with a prompt scenario (e.g. `stream`) to prove selection precedes the prompt. |
| `thinking` | Additive with `model`: advertises a `thought_level` option with `low`/`high` (default `high`) and accepts either value, returning the updated options. |
| `thinking-reject` | Additive with `model`: advertises the same `thinking` option but rejects every thinking write with `-32602` (simulates config/admin pinning). |
| `slow-thinking` | Additive with `thinking`: delays thinking config writes by `FAKE_AGENT_SLOW_CONFIG_MS` (default 150 ms), letting tests abort mid-write. |
| `thinking-defaults` | Additive with `model`: every model choice names its levels in `_meta.thinking_levels`, and the `thinking` option always displays the selected model's own default (`fake-model-a` low, `fake-model-b` high), like vibe-acp 3.2.10. |
| `first-switch-only` | Additive with `model`: a session honours its first model write; a later write to another model is acknowledged with the first model and not applied. A client that needs the other model must open a fresh session. |

`--error-code <negative int>` overrides the code used by the `error` scenario
(`-32603` is handled explicitly; any other code gets a generic message).

## Other methods

These are available in every scenario (capability-gated where noted):

| Method | Behaviour |
|---|---|
| `initialize` | Answers `protocolVersion: 1` (like vibe-acp, it ignores the requested version); under `--scenario init-error` it answers `-32603` "initialize refused" instead. |
| `authenticate` | `methodId: "browser-auth"` resolves `{}`; anything else is `-32602`. |
| `session/new` | Mints `sess-fake-1`, `sess-fake-2`, ... in order and returns `{sessionId}`. A relative/absent `cwd` is stored as-is; this agent performs no path validation. |
| `session/load` | Requires `loadSession`. Accepts `sess-canned-1` or a live session id, replays a `user_message_chunk` (`hist-1`) and an `agent_message_chunk` (`hist-2`) before resolving `{}`. Unknown ids -> `-32602` "Session not found: <id>" with `data.sessionId`. |
| `session/list` | Requires `sessionCapabilities.list`. Returns one canned session `{sessionId:"sess-canned-1", cwd:<request cwd or last known cwd>, title:"Fake canned session", updatedAt:"2026-11-23T00:00:00.000Z"}`. |
| `session/close` | Resolves `{}` and forgets the session (idempotent). Unknown id, or any id under `--scenario forget-session`, -> `-32602` "Session not found: <id>" with `data.sessionId`. |
| `session/prompt` | Unknown/closed session -> `-32002`. Otherwise runs the selected prompt scenario. |
| `session/cancel` (notification) | Marks that session cancelled; the `cancel` scenario's pending prompt then resolves `cancelled`. |
| any unknown request | `-32601` "Method not found: <method>" (the `"*"` fallback; never left unanswered). |
| any unknown notification | Logged/ignored. |

## Environment variables

| Variable | Meaning |
|---|---|
| `FAKE_AGENT_LOG` | Absolute path of a JSONL request log. Every dispatched request/notification appends one line: `{"kind":"recv","method":"<method>","id":<jsonrpc id or null>}`. Notification ids are `null`. Enables logging even without `--scenario log-requests`. |
| `FAKE_AGENT_LOG_RESET` | `1` truncates `FAKE_AGENT_LOG` at startup (otherwise the file is appended to). |
| `FAKE_AGENT_EVENTS` | Absolute path of a JSONL behaviour-event log: `session_new`, `session_close`, `session_cancel`, `cancel_observed`, `activity_thought_sent`, `late_updates_sent`, `permission_outcome`, `permission_error`, `fs_read_ok|error`, `fs_write_ok|error`, `fs_escape_denied|allowed`, `terminal_created|output|exit|killed|error`, `unknown_notification`. File contents are never logged; only paths, byte counts, codes, exit codes, messages and the `activity` sentinel marker (a positive control for the thought-exclusion tests). |
| `FAKE_AGENT_FS_PATHS` | Comma-separated absolute paths appended to the `fs-escape` scenario's read attempts (e.g. a symlink inside the temp root that points outside it). |
| `FAKE_AGENT_SLOW_CONFIG_MS` | Delay in milliseconds for a thinking write under `--scenario slow-thinking` (default 150). |

All log/event writes are `appendFileSync` one JSON object per line, so tests can read
them after the process exits. Missing parent directories are created.

## Notes for test authors

- Spawn with `node <repo>/tests/fake-agent/fake-agent.mjs` and `stdio: ["pipe","pipe","pipe"]`.
  stdout is protocol only; diagnostics go to stderr prefixed `fake-agent:`.
- The process exits `0` when its ACP connection closes (stdin EOF / client gone), so a
  client that ends the connection does not leave an orphan. The `crash` scenario is the
  only non-zero exit (`1`).
- `sessionCapabilities` values are objects on the wire (`{}` means supported), matching
  the ACP v1 schema; booleans would be rejected by the SDK's zod parser. `fork: {}` is
  included to mirror vibe-acp, but the SDK 2.9.1 stable `SessionCapabilities` type has no
  `fork` member, so a typed client strips it while the raw initialize JSON still carries
  it.
- `--check` assertions: set `FAKE_AGENT_LOG` and assert the log contains `initialize`
  but no `session/new` and no `session/prompt`.
- Typecheck/lint policy: this directory is intentionally plain `.mjs`. `tsconfig.json`
  includes only `.ts`/`.tsx`, so `npm run typecheck` ignores it; the flat ESLint config
  lints `**/*.mjs` with the repository's mandate rules (no network modules, no shell
  execution, no credential access), and this file is lint-clean without an ignore entry.
  Vitest's default `*.test.*`/`*.spec.*` globs do not pick it up as a test.
