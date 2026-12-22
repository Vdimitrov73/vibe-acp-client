/**
 * ACP `session/request_permission` -> OpenCode `ctx.permission.assert` bridge
 * for provider-backed calls. Same locked rules as the delegate plugin's
 * bridge (the former delegate plugin): `save: []` on every
 * assert, the answer is capped at the request's own one-time option by the
 * facade, and an unmapped kind is denied without asserting.
 *
 * Unlike the delegate bridge there is no execution-cap clock to pause here;
 * the facade permission manager's own timeout bounds an unanswered assert,
 * and an abort settles pending requests as cancelled.
 *
 * Vibe's own approval gate asks before calling a bridged host tool
 * (`mcp_opencode_host.<tool>`). That ask is allowed when `<tool>` was
 * advertised to the session; OpenCode runs the real host tool afterwards
 * and enforces its own policy there.
 */

import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { PendingPermission } from "vibe-acp-client/vibe";
import { BRIDGE_SERVER } from "./bridge.js";

/** The asserted subset of the plugin context (method syntax keeps branded ids assignable). */
export interface PermissionAssertSource {
  readonly permission: {
    assert(input: AssertInput): Promise<void>;
  };
}

export interface AssertInput {
  readonly sessionID: string;
  readonly agent?: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly save?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface BridgeContext {
  readonly sessionID: string;
  readonly agent?: string;
  /** Session working directory for relative path normalization (F4). */
  readonly cwd?: string;
}

/**
 * One tool-name mapping (F4): the OpenCode action to evaluate and the raw
 * input fields that carry its resource. Vibe 3.2.7 sends raw inputs with
 * snake_case keys (`file_path`), older callers with camelCase (`filePath`);
 * both spellings are accepted, `file_path` wins when only one is present, and
 * conflicting non-equal aliases are refused (fail closed) rather than silently
 * evaluating a different resource than the runtime executes. A known tool
 * whose field is missing or non-string is refused (never downgraded to the
 * prose title).
 */
interface NameAction {
  readonly action: string;
  readonly fields: readonly string[];
  readonly path?: boolean;
}

const FILE_PATH_FIELDS = ["file_path", "filePath"] as const;
const URL_FIELDS = ["url", "uri"] as const;

const NAME_ACTIONS: Readonly<Record<string, NameAction>> = {
  write_file: { action: "edit", fields: FILE_PATH_FIELDS, path: true },
  "file_system.write_file": { action: "edit", fields: FILE_PATH_FIELDS, path: true },
  edit: { action: "edit", fields: FILE_PATH_FIELDS, path: true },
  "file_system.edit": { action: "edit", fields: FILE_PATH_FIELDS, path: true },
  bash: { action: "shell", fields: ["command"] },
  "file_system.bash": { action: "shell", fields: ["command"] },
  git_bash: { action: "shell", fields: ["command"] },
  powershell: { action: "shell", fields: ["command"] },
  "process.start": { action: "shell", fields: ["command"] },
  grep: { action: "grep", fields: ["pattern"] },
  web_fetch: { action: "webfetch", fields: URL_FIELDS },
  "vibe.web_fetch": { action: "webfetch", fields: URL_FIELDS },
  "connector_web_search.open_url": { action: "webfetch", fields: URL_FIELDS },
  web_search: { action: "websearch", fields: ["query"] },
  "vibe.web_search": { action: "websearch", fields: ["query"] },
  read_file: { action: "read", fields: FILE_PATH_FIELDS, path: true },
  "file_system.read_file": { action: "read", fields: FILE_PATH_FIELDS, path: true },
  skill: { action: "skill", fields: ["name"] },
};

/** Windows absolute paths (drive or UNC) need win32 path rules on any host. */
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\)/;
const WEB_URL = /^https?:\/\//i;

/** Vibe's normalized name prefix for tools from the private host-tools MCP server. */
const HOST_TOOL_PREFIX = `mcp_${BRIDGE_SERVER.replace(/[^A-Za-z0-9_$]/g, "_")}.`;

interface LocatedPath {
  /** Resource passed to the action's permission assert. */
  readonly resource: string;
  /** Parent-directory glob for the `external_directory` assert, when outside cwd. */
  readonly externalDirectory?: string;
}

const MAX_SYMLINK_HOPS = 40;

/**
 * Resolves symlinks and Windows 8.3 short names for an existing path, or the
 * nearest existing ancestor (or dangling symlink target) when the leaf does
 * not exist yet. `realpathSync.native` is the OS canonicalizer on Windows
 * (`ADMINI~1` vs `Administrator` and drive-letter casing match only there).
 * The host filesystem is only touched when the path style matches the running
 * host; simulated/foreign paths keep their lexical form.
 */
function resolveRealPath(
  candidate: string,
  api: typeof posix | typeof win32,
  depth = 0,
): string {
  try {
    return api.normalize(realpathSync.native(candidate));
  } catch {
    try {
      if (lstatSync(candidate).isSymbolicLink()) {
        if (depth >= MAX_SYMLINK_HOPS) return candidate;
        const link = readlinkSync(candidate);
        return resolveRealPath(api.resolve(api.dirname(candidate), link), api, depth + 1);
      }
    } catch {
      // Candidate is missing or inaccessible; fall through to the parent.
    }
    const parent = api.dirname(candidate);
    if (parent === candidate) return candidate;
    const resolvedParent = resolveRealPath(parent, api, depth);
    return api.resolve(resolvedParent, api.basename(candidate));
  }
}

/**
 * Resolves a tool-supplied path against the session cwd. Inside the cwd the
 * resource is the cwd-relative path (OpenCode's convention); outside it the
 * absolute slashed path is the resource and the parent directory glob is the
 * `external_directory` resource OpenCode's built-in file tools would assert.
 * Both cwd and target are canonicalized through the same real-path helper
 * before containment and relative-path computation, so Windows short/long
 * path and drive-case variants match; a symlink inside the cwd that points
 * outside still asserts `external_directory` (for the resolved target).
 */
function locatePath(value: string, cwd: string | undefined): LocatedPath {
  const slashed = value.replace(/\\/g, "/");
  if (cwd === undefined) return { resource: slashed };
  const windows = WINDOWS_ABSOLUTE.test(cwd) || WINDOWS_ABSOLUTE.test(value);
  const api = windows ? win32 : posix;
  const base = api.resolve(cwd);
  const absolute = api.resolve(base, value);
  const fold = (candidate: string): string => (windows ? candidate.toLowerCase() : candidate);
  const isWithin = (root: string, target: string): boolean => {
    const foldedRoot = fold(root);
    const foldedTarget = fold(target);
    const separator = foldedRoot.endsWith(api.sep) ? "" : api.sep;
    return (
      foldedTarget === foldedRoot ||
      foldedTarget.startsWith(`${foldedRoot}${separator}`)
    );
  };
  const canResolveReal = windows === (process.platform === "win32");
  const resolvedBase = canResolveReal ? resolveRealPath(base, api) : base;
  const resolvedAbsolute = canResolveReal ? resolveRealPath(absolute, api) : absolute;
  if (isWithin(resolvedBase, resolvedAbsolute)) {
    const relative = api.relative(resolvedBase, resolvedAbsolute).replace(/\\/g, "/");
    return { resource: relative.length > 0 ? relative : "." };
  }
  const resource = resolvedAbsolute.replace(/\\/g, "/");
  const directory = api
    .dirname(resolvedAbsolute)
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  return { resource, externalDirectory: directory.length > 0 ? `${directory}/*` : "/*" };
}

function fieldResource(request: PendingPermission, fields: readonly string[]): string | null {
  const raw = request.toolCall.rawInput;
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  let found: string | undefined;
  for (const field of fields) {
    const value = record[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.length === 0) return null;
    if (found !== undefined && found !== value) return null;
    found = value;
  }
  return found ?? null;
}

const ALLOW: { readonly kind: "allow_once" } = { kind: "allow_once" };
const DENY: { readonly kind: "deny" } = { kind: "deny" };

export interface PermissionMapping {
  readonly action: string;
  readonly resources: readonly [string];
  /**
   * When a file operation leaves the session cwd, the `external_directory`
   * resource OpenCode asserts before the action itself (same shape its
   * built-in file tools use: the parent directory followed by `/*`).
   */
  readonly externalDirectory?: readonly [string];
}

/**
 * The mapping table (F4): known tool names map first (write_file/edit ->
 * edit[file_path], bash family -> shell[command], grep/web_fetch/web_search/
 * read_file/skill likewise) with the resource extracted from the raw input
 * field; a known tool missing its field is refused. Unknown names fall
 * back to the kind table (read/edit family/execute/fetch) with the title as
 * resource. An unknown generic tool carrying a structured http(s) `url`
 * field maps to webfetch from that field only, never from the prose title.
 * Resources are data, never parsed as instructions.
 */
export function mapPermissionRequest(
  request: PendingPermission,
  cwd?: string,
): PermissionMapping | null {
  const name = request.toolCall.name?.trim() ?? "";
  const byName = NAME_ACTIONS[name];
  if (byName !== undefined) {
    const resource = fieldResource(request, byName.fields);
    if (resource === null) return null;
    if (byName.path === true) {
      const located = locatePath(resource, cwd);
      return {
        action: byName.action,
        resources: [located.resource],
        ...(located.externalDirectory === undefined
          ? {}
          : { externalDirectory: [located.externalDirectory] }),
      };
    }
    return { action: byName.action, resources: [resource] };
  }
  const kind = request.toolCall.kind.trim().toLowerCase();
  const title = request.toolCall.title.trim();
  const resource = title.length > 0 ? title : name;
  if (resource.length === 0) return null;
  switch (kind) {
    case "read":
      return { action: "read", resources: [resource] };
    case "edit":
    case "write":
    case "delete":
    case "move":
      return { action: "edit", resources: [resource] };
    case "execute":
      return { action: "shell", resources: [resource] };
    case "fetch":
      return WEB_URL.test(resource) ? { action: "webfetch", resources: [resource] } : null;
    default: {
      // Connector/MCP tools arrive as kind "other"; a URL in the structured
      // raw input is the only safe way to classify them as a web fetch.
      const url = fieldResource(request, URL_FIELDS);
      if (url !== null && WEB_URL.test(url)) {
        return { action: "webfetch", resources: [url] };
      }
      return null;
    }
  }
}

export function createPermissionBridge(options: {
  readonly assert: (input: AssertInput) => Promise<void>;
  readonly context: BridgeContext;
  readonly signal: AbortSignal;
  /** Host-tool names advertised to this Vibe session (R15). */
  readonly hostTools?: readonly string[];
}): (request: PendingPermission) => Promise<{ kind: "allow_once" } | { kind: "deny" }> {
  const advertisedHostTools = new Set(options.hostTools ?? []);
  return async (request) => {
    if (options.signal.aborted) return DENY;
    const toolName = request.toolCall.name?.trim() ?? "";
    if (toolName.startsWith(HOST_TOOL_PREFIX)) {
      // Vibe's approval gate for calling a bridged host tool. OpenCode runs
      // the real host tool after the park and applies its own permissions.
      const hostTool = toolName.slice(HOST_TOOL_PREFIX.length);
      return advertisedHostTools.has(hostTool) ? ALLOW : DENY;
    }
    const mapping = mapPermissionRequest(request, options.context.cwd);
    if (mapping === null) return DENY;
    const target = {
      sessionID: options.context.sessionID,
      ...(options.context.agent === undefined ? {} : { agent: options.context.agent }),
    };
    const metadata = {
      requestId: request.id,
      acpSessionId: request.sessionId,
      toolCallId: request.toolCall.toolCallId,
      tool: request.toolCall.name,
      title: request.toolCall.title,
      kind: request.toolCall.kind,
      dangerous: request.dangerous,
    };
    try {
      if (mapping.externalDirectory !== undefined) {
        // OpenCode's built-in file tools gate paths outside the workspace
        // with external_directory before evaluating the action itself.
        await options.assert({
          ...target,
          action: "external_directory",
          resources: [...mapping.externalDirectory],
          save: [],
          metadata: { ...metadata, action: mapping.action },
        });
      }
      await options.assert({
        ...target,
        action: mapping.action,
        resources: [...mapping.resources],
        save: [],
        metadata,
      });
      return ALLOW;
    } catch {
      // OpenCode deny, abort or a broken assert: the facade answers cancelled.
      return DENY;
    }
  };
}
