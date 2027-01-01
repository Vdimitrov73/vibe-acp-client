# ACP v1 compatibility matrix: vibe-acp-client <-> vibe-acp

Final version (T20), matching the implemented client. Initial matrix: T06.

> Correction (2026-12-13, N17): the `session/fork` and
> `session/set_config_option` rows in 1.1 and the section 8.3 gap list
> below are updated - both methods are implemented now. The rest of
> this matrix is the T20 record (vibe 3.1.4 sources); other line
> references are historical and were not refreshed.
>
> Correction (2027-01-01): the elicitation rows describe the current client,
> and the SDK method names were checked against the locked 2.15.0.

Sources:
- `docs/research/vibe-harness.md` (T01) - vibe-acp behavior, cited as
  `vibe/<file>:<line>` (repo github.com/mistralai/mistral-vibe @ 3.1.4,
  Python SDK `agent-client-protocol==0.11.0`)
- `docs/research/acp-protocol.md` (T02) - spec v1 + TS SDK, cited as `T02 sec. N`
- cross-source gotchas (T03): archived at tag `archive/process-docs-pre-v0.2.0`
- `docs/research/vibe-check-output.md` (T19) - real `--check` transcript

SDK column = export from `@agentclientprotocol/sdk@2.15.0` (root export is the v1
stable API, `PROTOCOL_VERSION = 1`). Spec column =
https://agentclientprotocol.com/protocol/v1/<page>.md.

Client support legend: `implemented` = handler or call exists in `src/`;
`not implemented` = deliberately out of scope; `not advertised` = capability
omitted so the agent cannot send it.

## 1. Full compatibility matrix

### 1.1 Lifecycle: client -> agent methods

| ACP feature | Spec ref | SDK support (2.15.0) | Our client support | vibe-acp behavior (repo file:line) |
|---|---|---|---|---|
| initialize (protocolVersion negotiation) | /protocol/v1/initialization.md | `request(methods.agent.initialize, {protocolVersion: PROTOCOL_VERSION, clientCapabilities, clientInfo})` | implemented: sends 1, requires response 1, otherwise closes with a `ProtocolError` (`src/acp/client.ts:282-302`) | Ignores the client's version (`del protocol_version`, vibe/acp/agent.py:485) and always answers 1 (agent.py:532). Never attempt v2 |
| initialize clientCapabilities: fs / terminal / elicitation | /protocol/v1/initialization.md#client-capabilities | typed `InitializeRequest.clientCapabilities` | implemented: advertises `fs`, `terminal` and `elicitation.form` only when handlers exist (`--check`: `fs` and `terminal`; the provider: `elicitation.form`); `plan` absent (`buildAdvertisedCapabilities` in `src/acp/client.ts`). If the agent refuses `initialize` with elicitation advertised, the client retries without it | Reads `fs.*` -> enables fs client tools (agent.py:690-694); `terminal: true` -> terminal tool (695-696); without `elicitation.form` interactive user-input tools are disabled (680-684, 613-617) |
| initialize `_meta` opt-ins (browser-auth-delegated, terminal-auth) | /protocol/v1/extensibility.md | pass-through in `clientCapabilities._meta` | not sent. Auth is handled by the official CLI; the client does not implement an auth flow | `browser-auth-delegated` only if opted in; terminal `vibe-setup` only if `_meta["terminal-auth"]=true` (agent.py:488-514, vibe/acp/auth.py:168-175) |
| initialize response: agentCapabilities | /protocol/v1/initialization.md | typed `InitializeResponse.agentCapabilities` | implemented: derives `AgentFeature` set; gates feature use (`src/acp/client.ts:698-712`) | Advertises `loadSession: true`, `promptCapabilities {audio:false, embeddedContext:true, image:true}`, `sessionCapabilities {list,fork,close}`, agentInfo (agent.py:520-538) |
| authenticate + authMethods | /protocol/v1/authentication.md | `methods.agent.authenticate` | not implemented: auth methods are reported by `--check`, never invoked. Auth failures are surfaced as instructions to run the official Vibe CLI setup | initialize does not require auth; authMethods: `browser-auth`, optional delegated/terminal methods (agent.py:478-545; auth.py:177-184, 224-252). Unauthenticated failure appears later at session/new |
| session/new (cwd, mcpServers, additionalDirectories) | /protocol/v1/session-setup.md#creating-a-session | `methods.agent.session.new`; high-level `buildSession` | implemented: absolute realpath cwd, `mcpServers` empty unless the caller passes entries (the provider's host-tools bridge), no additional directories (`src/session/manager.ts:146-190`) | Params cwd required, mcpServers, additionalDirectories (agent.py:548-562, 618-629). Unauthenticated -> -32000 (631-636) |
| session/prompt | /protocol/v1/prompt-turn.md | `methods.agent.session.prompt` -> `{stopReason}` | implemented: one prompt at a time; text and image content; returns `PromptResult` with stopReason/usage/duration (`manager.ts:191-254`) | Text/image/resource blocks; slash commands may short-circuit (agent.py:813-903). stopReason end_turn/cancelled/max_tokens/max_turn_requests/refusal |
| session/cancel | /protocol/v1/prompt-turn.md#cancellation | `methods.agent.session.cancel` notification | implemented: sends the notification, waits up to 5 s, answers pending permissions `cancelled` (`manager.ts:255-280`) | Pending prompt resolves `cancelled` (agent.py:863-872, 1000-1006) |
| session/load (loadSession gate, replay, unknown id) | /protocol/v1/session-setup.md#loading-sessions | `methods.agent.session.load` | implemented only when `loadSession` is advertised; replays updates into the store; -32002 and -32602 become `SessionError` (`manager.ts:306-350, 494-511`) | Pages full stored history and replays it as `session/update` before responding (agent.py:573-599, 663-669). Unknown id -> -32602 "Session not found" (637-640) |
| session/list | /protocol/v1/session-list.md | `methods.agent.session.list` | implemented only when `sessionCapabilities.list`; `nextCursor` followed opaquely (`manager.ts:281-305`) | `cursor` ignored (`del cursor`, agent.py:1055); no server-side pagination (1052-1071) |
| session/resume (unstable) | /protocol/v1/session-setup.md#resuming-sessions | `methods.agent.session.resume` | not implemented (feature is recorded in the ledger but unused) | Re-creates a non-live session (agent.py:1158-1180); unstable |
| session/fork (unstable) | /protocol/v1/session-setup.md | unstable surface (literal method name, absent from stable SDK types) | implemented when `sessionCapabilities.fork` is advertised: message id required, sent both top-level and in `_meta.messageId` (N2, 2026-12-13); forked handle becomes active (`src/session/manager.ts:518`) | Fork at a message id (agent.py:1125-1139); advertised in sessionCapabilities.fork |
| session/close | /protocol/v1/session-setup.md#closing-active-sessions | `methods.agent.session.close` | implemented only when `sessionCapabilities.close`; -32002 or -32602 (vibe's SessionNotFoundError) treated as idempotent success (`manager.ts:352-372`) | Closes/removes the live session; unknown id -> SessionNotFoundError -32602 (agent.py:1006-1012) |
| session/set_session_mode | /protocol/v1/session-modes.md | `methods.agent.session.setMode` | not implemented | Switches approval policy (agent.py:1074-1082) |
| session/set_config_option | /protocol/v1/session-config-options.md | `methods.agent.session.setConfigOption` | implemented generically (`SessionManager.setConfigOption`, `src/session/manager.ts:227`; facade `setModel`/`setConfigOption`): advertised-choice validation plus snapshot confirmation, except `thought_level`, which is confirmed by write ack (F11); an agent `-32602`/`-32002` rejection becomes `ConfigOptionRejectedError` carrying only `configId`/`value` (no raw agent text); config updates received from the agent are rendered | Supported ids mode/agent/model/thinking/max_turns/max_tokens; other ids -> -32602 (agent.py:1085-1122) |
| ext session/delete (`_/session/delete`) | /protocol/v1/session-delete.md | `methods.agent.session.delete` where advertised | not implemented | Ext method on the wire (agent.py:401-413, 1234) |

### 1.2 session/update variants (agent -> client notification)

Spec v1 catalog = 19 variants. The reducer has an explicit case for every one
(`src/state/reducer.ts:899-997`); unknown tags land in `unknownUpdates`.

| Update variant | Spec ref | Our client support | vibe-acp behavior (repo file:line) |
|---|---|---|---|
| user_message_chunk | /protocol/v1/prompt-turn.md | implemented: append by message id | Emitted on load replay and live (session_updates.py:303; agent.py:592, 765) |
| agent_message_chunk (text deltas) | /protocol/v1/prompt-turn.md | implemented: deltas appended per message id | session_updates.py:309 |
| agent_thought_chunk | /protocol/v1/prompt-turn.md | implemented: rendered as reasoning | session_updates.py:315-326 |
| tool_call | /protocol/v1/tool-calls.md | implemented: keyed by toolCallId; kind/status/locations/rawInput | session_updates.py:337; kinds from `_TOOL_KINDS` |
| tool_call_update (content replaces whole array) | /protocol/v1/tool-calls.md | implemented: content replaces prior content; diff items become DiffSegment; terminal refs recorded | session_updates.py:371, 421-485; tool_io.py:76-85 |
| plan | /protocol/v1/agent-plan.md | implemented: whole-block replace (plan is not advertised but is rendered if sent) | session_updates.py:748 |
| plan_update / plan_removed | /protocol/v1/agent-plan.md | implemented: entries updated/removed | capability-gated agent-side (`plan:{}`) |
| session_info_update | /protocol/v1/session-list.md#updating-session-metadata | implemented: title/updatedAt patch | session_updates.py:816 |
| available_commands_update | /protocol/v1/slash-commands.md | implemented: replaces command list | sent after session start (agent.py:1810-1812) |
| config_option_update | /protocol/v1/session-config-options.md#from-the-agent | implemented: replaces config options | agent.py:1814-1821 |
| current_mode_update | /protocol/v1/session-modes.md | implemented: rendered as a notice | unstable surface |
| usage_update | /protocol/v1/prompt-turn.md | implemented: sets `ViewState.usage` and upserts one ephemeral `Context usage` segment (id `usage:current`); a `notice` titled `Context usage` replaces the same segment instead of appending | vibe sends usage repeatedly per turn (`_send_usage_update`) and may pair it with a notice; it can also return `usage` on PromptResponse (unstable) |
| notice | /protocol/v1/ (session notices) | implemented: severity preserved verbatim | capability-gated (`session.notices`) |
| compaction_update, compaction_summary_chunk | /protocol/v1/ (compaction) | implemented: rendered as notices/chunks | capability-gated (`session.compaction`) |
| subagent_update | /protocol/v1/subagents.md | implemented: rendered as a notice | capability-gated (`subagents`) |
| session_message, session_message_chunk | /protocol/v1/ (subagents/messages) | implemented: rendered as messages/chunks | capability-gated |
| unknown tag | - | dropped by the SDK router before our handlers; the reducer default records it defensively | extension notifications (`_/session/retrying`, `_/config/changed`, `_/voice/*`) are logged and ignored |

`_`-prefixed extension notifications (`_/session/retrying`, `_/config/changed`,
`_/voice/*`) are received via the wildcard handler and logged to the diagnostics
log only; they are intentionally not recorded in `ViewState.unknownUpdates`
(`store.applyNotification` has no production caller), so a retry storm is visible
in the log, not in the UI.

### 1.3 Agent -> client reverse requests

| Request | SDK support | Our client support | vibe-acp behavior + security rule |
|---|---|---|---|
| session/request_permission | `onRequest(methods.client.session.requestPermission, ...)` | implemented: interactive queue, default ask, dynamic option ids, 300 s timeout -> cancelled, cancel-all on session cancel/shutdown (`src/permissions/`). `cancelled` is a deny. A request whose `toolCall` carries only `toolCallId` (vibe 3.2.7 main-session shape) is enriched from cached `session/update` `tool_call` / `tool_call_update` details, including `_meta.tool_name` (`observeUpdate`). The provider bridge allows Vibe's gate ask for a bridged host tool (`mcp_opencode_host.<tool>`) only when `<tool>` was advertised to the session; OpenCode enforces the host tool's own permission checks | agent.py:915-923, 1527-1591 (sub-agent calls carry a full ToolCallUpdate, main-session calls only the id); options from build_permission_options (utils.py:46-121): allow_once/allow_always/allow_always_permanent/reject_once, or path-scoped allow_session_*/allow_permanent_*. Never hardcode ids |
| elicitation/create | `onRequest(methods.client.elicitation.create, ...)` | implemented when the caller supplies a handler: the provider shows an OpenCode form; without a handler the capability is not advertised and a request is answered -32602 (`src/acp/client.ts`) | form mode only if `elicitation.form`; cancelled denies (agent.py:968-997). Without the cap interactive tools are disabled (613-617, 680-684) |
| fs/read_text_file | `onRequest(methods.client.fs.readTextFile, ...)` | implemented: root jail, symlink-safe, 1 MiB cap, -32602 on rejection (`src/acp/fs.ts`) | tool_io.py:39-45 |
| fs/write_text_file | `onRequest(methods.client.fs.writeTextFile, ...)` | implemented: root jail, parent must exist, 5 MiB cap, creates missing file | tool_io.py:50-55 |
| terminal/create | `onRequest(methods.client.terminal.create, ...)` | implemented: argv array, `shell:false`, jailed cwd, filtered env, no PTY | tool_io.py:60-74 |
| terminal/output | `onRequest(terminal.output)` | implemented: 256 KiB buffer, outputByteLimit truncation | tool_io.py:101-106 |
| terminal/wait_for_exit | `onRequest(terminal.waitForExit)` | implemented: resolves once on exit | tool_io.py:91-96 |
| terminal/kill | `onRequest(terminal.kill)` | implemented: SIGTERM with 500 ms grace, then SIGKILL; id stays valid | tool_io.py:109-111 |
| terminal/release | `onRequest(terminal.release)` | implemented: kill if running, invalidate id, idempotent; releaseAll on close/disconnect | tool_io.py:115-117 |
| unknown / unadvertised requests | SDK `"*"` fallback | policy: -32601 explicitly, never leave a request unanswered | vibe's ACP path never calls mcp/* |

### 1.4 Error codes

| Code | Meaning (spec) | Our client handling | vibe-acp behavior |
|---|---|---|---|
| -32700 | parse error | fatal protocol error; stdout must be JSON | stdio NDJSON; 50 MB message buffer in the Python SDK |
| -32600 | invalid request | never send arrays; first call is initialize | - |
| -32601 | method not found | our answer to unknown agent->client requests | - |
| -32602 | invalid params | fs path/size rejections; an unknown session id becomes `SessionError` on load and idempotent success on close; other cases render as a user-facing failure | unknown session on load AND close -> -32602 "Session not found" (agent.py:637-640, 1006-1012); unknown config id -> -32602 (1085-1122) |
| -32603 | internal error | surfaced | - |
| -32800 | request cancelled | cancellation, not an error banner | - |
| -32000 | auth required | `AuthError` with the official setup hint; never reads credentials; message text is also sniffed for auth wording | session/new or prompt without auth -> -32000 "Missing API key for ..." (agent.py:631-636) |
| -32002 | resource not found | unknown terminal id; close of an already-forgotten session is idempotent success (same as -32602); load of an unknown session is a `SessionError` | spec uses -32002; vibe uses -32602 for load and close (agent.py:1006-1012) |
| -31001..-31008 | vibe app errors | typed user-presentable failures | rate limit, config, conversation limit, context too long, refusal, compaction, invalid image, images unsupported (exceptions.py:31-46, 186-216) |

## 2. Client capabilities advertised (actual)

| Capability in initialize | Advertised? | Backing implementation |
|---|---|---|
| `fs.readTextFile: true` | yes, when the fs handler exists | `src/acp/fs.ts` + `src/acp/path-guard.ts`; jail and size caps |
| `fs.writeTextFile: true` | yes | same jail; creates missing files; never creates directories |
| `terminal: true` | yes, when the terminal host exists | all five terminal handlers in `src/acp/terminal.ts` |
| `elicitation: { form: {} }` | yes, when an elicitation handler exists (the provider, when OpenCode's form service is available; not `--check`) | `opencode-vibe-provider/src/elicitation.ts`; dropped for that child if the agent refuses it |
| `plan: {}` | no | reducer renders plan updates if an agent sends them anyway |
| `session.notices`, `session.compaction`, `subagents` | no | not needed for the current UI |
| `_meta` auth opt-ins | no | authentication belongs to the official CLI |
| `clientInfo {name, version, title}` | yes (`name: vibe-acp-client`) | never uses a `JetBrains.` prefix, which would change vibe auth behavior (agent.py:515-519) |

Rule: a capability is advertised only when every method it implies has a
registered handler. Omitting a capability is the primary tolerance mechanism.

## 3. Security rules for reverse requests

| Reverse request | Rule |
|---|---|
| fs/read_text_file, fs/write_text_file | Every path is re-validated at use time against the realpath root set; symlink escapes rejected; NUL/relative paths rejected; caps 1 MiB read / 5 MiB write; -32602 on rejection |
| terminal/* | argv array with `shell:false`; cwd inside the jail; env allowlist; per-terminal output buffer; release kills and invalidates; all terminals killed on close and connection loss |
| session/request_permission | Default ask; dangerous requests (execute/edit/write/delete/move, or session/permanent grants) are never auto-approved; timeout cancels; all pending requests answered `cancelled` on cancel/shutdown |
| elicitation/create | Advertised only with a handler. Form mode only; a form nobody opens is cancelled after the grace period; -32602 without a handler |
| unknown requests | -32601; never silence (an unanswered request deadlocks the agent) |
| session/update and extension notifications | Treated as untrusted text; sanitized before rendering; unknown methods logged and ignored |

## 4. Extensibility / unknown-update policy

- The SDK v1 stable `SessionUpdate` union is closed: an unknown tag is logged
  and dropped inside the SDK router and never reaches `onNotification("*")`.
  The `"*"` fallback only sees unknown notification methods.
- The state store still has a total `default` branch that records the tag in
  `unknownUpdates`, leaves state intact and never throws. This is defensive; it
  also keeps a future bridge from crashing the UI.
- Custom data goes in `_meta` only; custom methods are `_`-prefixed. Unknown
  requests get -32601.
- Never send or import protocol v2. Send 1; close on a non-1 answer.
- Open-enum strings (notice severity, compaction status) are preserved verbatim
  and rendered generically.
- Batches (JSON arrays) are never sent.

## 5. ProtocolVersion 1 policy

1. Send `protocolVersion: 1` in every initialize (`src/acp/client.ts:282-291`).
2. Accept only a `1` answer. Anything else closes the connection and reports
   "agent requires ACP protocol vX; this client supports v1 only".
3. Never probe the agent version to decide protocol behavior; use advertised
   capabilities instead.
4. `--check` prints the negotiated version and exits 0 only for v1.

## 6. Vibe-specific behaviors baked into the client

1. Unauthenticated session/new -> -32000. Surface "run the official Vibe CLI
   setup"; never read, copy, log or inject credentials.
2. `session/load` and `session/list` require vibe >= 2.2.0; gate on
   `loadSession` / `sessionCapabilities.list`, not on a version string.
3. `session/load` replays the entire history before responding; the reducer
   consumes the replay and does not treat it as new output.
4. vibe `session/list` ignores `cursor`: no server-side pagination.
5. Persistence belongs to vibe (`~/.vibe/vibehistory`, `~/.vibe/logs`). The
   client never writes to `~/.vibe` and keeps no local session database.
6. stdout is JSON-RPC NDJSON only, even when piped; stderr is diagnostics.
   Non-JSON stdout is a fatal protocol error. Lines can be multi-MB.
7. Spawn `vibe-acp` with no required args, cwd = project dir, stdio pipes, no
   PTY. Shutdown: close stdin, then SIGTERM, then SIGKILL.
8. Project config `<cwd>/.vibe/config.toml` loads only for trusted cwd; the
   client never edits trust files or prompts for trust.
9. Session ids come from vibe; `session/load` uses the stored id.
10. Without fs/terminal capabilities the harness runs shell/file actions itself;
    this client implements and advertises both together.

## 7. Compatibility problems (P-list)

- P1. vibe ignores the requested protocol version and answers 1; never send 2.
- P2. The unstable surface (resume, fork, usage on responses, elicitation,
  plan) can change between releases: gate on capabilities, tolerate absence.
- P3. `session/load` replay burst arrives before the response; buffer it.
- P4. `session/list` ignores the cursor and may grow unbounded.
- P5. Permission option ids vary per call (4 base + path-scoped variants);
  render dynamically. `cancelled` means deny.
- P6. Error-code drift for unknown sessions: spec -32002, vibe -32602. Handle
  both.
- P7. Auth error drift: -32000 normally, but sniff message text for
  "auth required"/"Missing API key" as well.
- P8. Without `elicitation.form` vibe disables interactive user-input tools;
  advertise only if forms are truly rendered (the provider does, `--check`
  does not).
- P9. Closed SDK update union: unknown variants are dropped by the SDK, not
  delivered; the audit-list fallback lives in the reducer.
- P10. Auth is not enforced at initialize; failures appear at session/new or
  prompt.
- P11. stdout purity and multi-MB lines; stderr is never protocol.
- P12. Project config only for trusted cwd.
- P13. Child env overrides `~/.vibe/.env`; forward only explicit vars.
- P14. Turn completion is the prompt response stopReason, not drain heuristics;
  harness failures arrive as JSON-RPC errors.
- P15. Kill process trees by group/PID, never by name, with bounded waits.
- P16. `vibe acp --help` does not exist; `vibe-acp` is a separate binary.
- P17. Real-protocol claims are from the pinned vibe/SDK sources and one live
  `--check` handshake; no live multi-turn session has been captured.

## 8. Verified against

### 8.1 Fake agent (offline, deterministic)

`tests/integration/` spawns `tests/fake-agent/fake-agent.mjs` with
`stdio: ["pipe","pipe","pipe"]`. Scenarios cover initialize/capabilities,
streaming text/reasoning/tool calls/diff/plan, fs read/write/escape, terminal
lifecycle (create/output/wait/kill/release), permission allow/reject/cancel,
cancel, agent error, agent crash, unknown update plus unknown notification,
no-capabilities, auth-required and request logging. Set `FAKE_AGENT_LOG` to a
JSONL path to assert exactly which requests were sent; `FAKE_AGENT_EVENTS`
records behaviour events.

`--check` against the fake agent (2026-11-23):

```
protocolVersion: 1
agentInfo.name: fake-vibe
agentInfo.version: 0.0.0-test
agentCapabilities: {"loadSession":true,"promptCapabilities":{"image":true,"embeddedContext":true,"audio":false},"sessionCapabilities":{"list":{},"close":{},"fork":{}}}
clientCapabilities: {"fs":{"readTextFile":true,"writeTextFile":true},"terminal":true}
supportedFeatures: prompt.embeddedContext, prompt.image, session.close, session.list, session.load
authMethods: browser-auth (reported only; --check does not authenticate)
result: ok
```

### 8.2 Real vibe-acp (diagnostic only)

On 2026-11-23, `vibe-acp` 3.1.2 was discovered at
`/home/user/.local/bin/vibe-acp` (source `known-location`) and `--check`
completed with exit 0. The transcript is reproduced in
`docs/research/vibe-check-output.md`. It confirms: protocolVersion 1,
`agentInfo` name `@mistralai/mistral-vibe`, version `3.1.2`, title
`Mistral Vibe`; `loadSession: true`; `sessionCapabilities {list,fork,close}`;
`promptCapabilities {image:true, embeddedContext:true, audio:false}`; and one
auth method (`browser-auth`). Only the initialize handshake was performed; no
session was created and no model prompt was sent.

The not-installed branch was verified by pointing `--vibe-acp` at a missing
path: exit 1, a clear `vibe-acp not found` message, the official install
instruction and the override hint. See the same transcript.

### 8.3 Gaps

- Live real-harness prompts are not part of CI (they require explicit
  authorization and are billable); manual runs are recorded in `docs/qa/`.
- `session/resume`, `session/delete` and `set_session_mode` are not
  implemented. (`session/fork` and `session/set_config_option` are
  implemented; see the corrected 1.1 rows, updated 2026-12-13.)
- Only protocol v1 is supported.

## 9. Consumers of this client

The wire surface documented above is produced by `src/vibe/index.ts`, the
facade shared by the standalone diagnostic CLI (`--check`) and by the
OpenCode provider plugin (`opencode-vibe-provider/`, provider `vibe-agent`;
the former `opencode-plugin/` delegate package was removed on 2026-12-12).
Headless consumption changed no wire behavior: the same `initialize`
handshake, the same reverse `fs/*` / `terminal/*` handlers, the same
`session/request_permission` answers (`allow_once` or `cancelled`). The
provider advertises no `fs` or `terminal` capability, and adds
`elicitation.form` and the documented `_meta` thinking-level advert; see `docs/vibe-provider.md`.
