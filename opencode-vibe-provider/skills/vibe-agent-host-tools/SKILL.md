---
name: vibe-agent-host-tools
description: Use the OpenCode host tools bridged into Mistral Vibe through mcp_opencode_host. Prefer host todowrite, skill, question (when bridged), and subagent; always spawn subagents through the host subagent tool while it is advertised, never through Vibe's internal agents namespace; delegate in the background using exact provider/model or provider/model#variant syntax.
---

# Vibe Agent Host Tools

When the OpenCode host-tools bridge is active, OpenCode exposes selected host
tools to Mistral Vibe through the MCP server `mcp_opencode_host` (tool names
look like `mcp_opencode_host.<tool>`). Prefer these bridged host tools over
Vibe's own equivalents when they are advertised:

- `mcp_opencode_host.todowrite` - write the todo list through OpenCode so it
  renders in OpenCode's panel instead of keeping a separate todo list.
- `mcp_opencode_host.skill` - load skills from OpenCode's skill folders and
  skill catalogue.
- `mcp_opencode_host.question` - ask the user through OpenCode's question dock
  when this tool is bridged and advertised. If it is not advertised, ask the
  question in ordinary chat instead.
- `mcp_opencode_host.subagent` - delegate a self-contained task to another
  OpenCode agent.

## Delegating with subagent

While `mcp_opencode_host.subagent` is advertised, use it for every subagent spawn. Never spawn children through Vibe's internal `agents` or `subagent` namespace; those children are invisible to OpenCode and OpenChamber. If the host subagent tool is not advertised, report that and ask the user instead of falling back.

Call `mcp_opencode_host.subagent` only for work that can proceed independently.
The subagent runs in the background in OpenCode: its result arrives later as a
new message only after the current turn ends. Do not poll or wait for it, do
not hold the turn open, and do not invent a blocking wait - finish any remaining
independent steps and end your turn.

Pass the model exactly as `provider/model` or `provider/model#variant` (for
example `vibe-agent/mistral-large-4` or `vibe-agent/mistral-large-4#high`).
Do not rewrite, shorten, or split the provider, model, or variant. Give a clear,
self-contained prompt, and set `agent` to a subagent-capable agent.
