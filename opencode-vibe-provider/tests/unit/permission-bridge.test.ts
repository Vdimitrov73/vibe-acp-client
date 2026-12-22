import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPermissionBridge, mapPermissionRequest } from "../../src/permission-bridge.js";

function request(over: {
  name?: string;
  kind?: string;
  title?: string;
  rawInput?: unknown;
}) {
  return {
    id: "req-1",
    sessionId: "sess-stub",
    dangerous: false,
    toolCall: {
      toolCallId: "tc-1",
      title: over.title ?? "title",
      kind: over.kind ?? "other",
      name: over.name ?? null,
      ...(over.rawInput === undefined ? {} : { rawInput: over.rawInput }),
    },
  } as never;
}

describe("mapPermissionRequest (F4)", () => {
  it("maps known tools by name with structured resources", () => {
    expect(
      mapPermissionRequest(
        request({ name: "bash", rawInput: { command: "npm test" } }),
      ),
    ).toEqual({ action: "shell", resources: ["npm test"] });
    expect(
      mapPermissionRequest(
        request({ name: "read_file", rawInput: { filePath: "/tmp/opencode/ws/a.txt" } }),
        "/tmp/opencode/ws",
      ),
    ).toEqual({ action: "read", resources: ["a.txt"] });
    expect(
      mapPermissionRequest(
        request({ name: "write_file", rawInput: { filePath: "C:\\ws\\b.txt" } }),
        "C:\\ws",
      ),
    ).toEqual({ action: "edit", resources: ["b.txt"] });
    expect(
      mapPermissionRequest(request({ name: "grep", rawInput: { pattern: "todo" } })),
    ).toEqual({ action: "grep", resources: ["todo"] });
    expect(
      mapPermissionRequest(request({ name: "web_fetch", rawInput: { url: "https://x.test" } })),
    ).toEqual({ action: "webfetch", resources: ["https://x.test"] });
  });

  it("refuses a known tool whose resource field is missing", () => {
    expect(mapPermissionRequest(request({ name: "bash", rawInput: {} }))).toBeNull();
    expect(mapPermissionRequest(request({ name: "bash", title: "Run it" }))).toBeNull();
    expect(
      mapPermissionRequest(request({ name: "read_file", rawInput: { filePath: 3 } })),
    ).toBeNull();
  });

  it("maps Vibe 3.2.7 snake_case raw inputs and meta-normalized tool names", () => {
    expect(
      mapPermissionRequest(
        request({ name: "read_file", rawInput: { file_path: "/tmp/opencode/ws/a.txt" } }),
        "/tmp/opencode/ws",
      ),
    ).toEqual({ action: "read", resources: ["a.txt"] });
    expect(
      mapPermissionRequest(
        request({ name: "write_file", rawInput: { file_path: "C:\\ws\\b.txt" } }),
        "C:\\ws",
      ),
    ).toEqual({ action: "edit", resources: ["b.txt"] });
    expect(
      mapPermissionRequest(request({ name: "skill", rawInput: { name: "report" } })),
    ).toEqual({ action: "skill", resources: ["report"] });
  });

  it("refuses conflicting path and URL aliases instead of choosing one", () => {
    expect(
      mapPermissionRequest(
        request({
          name: "read_file",
          rawInput: { file_path: "/tmp/ws/a.txt", filePath: "/tmp/ws/b.txt" },
        }),
        "/tmp/ws",
      ),
    ).toBeNull();
    expect(
      mapPermissionRequest(
        request({
          name: "read_file",
          rawInput: { file_path: "/tmp/ws/a.txt", filePath: "/tmp/ws/a.txt" },
        }),
        "/tmp/ws",
      ),
    ).toEqual({ action: "read", resources: ["a.txt"] });
    expect(
      mapPermissionRequest(
        request({
          name: "open_url",
          kind: "other",
          rawInput: { url: "https://x.test/a", uri: "https://evil.test/b" },
        }),
      ),
    ).toBeNull();
    expect(
      mapPermissionRequest(
        request({
          name: "open_url",
          kind: "other",
          rawInput: { url: "https://x.test/a", uri: "https://x.test/a" },
        }),
      ),
    ).toEqual({ action: "webfetch", resources: ["https://x.test/a"] });
  });

  it("asserts external_directory first when a path leaves the session cwd", () => {
    const outside = mapPermissionRequest(
      request({ name: "read_file", rawInput: { file_path: "C:\\other\\notes.txt" } }),
      "C:\\ws",
    );
    expect(outside).toEqual({
      action: "read",
      resources: ["C:/other/notes.txt"],
      externalDirectory: ["C:/other/*"],
    });
    expect(
      mapPermissionRequest(
        request({ name: "edit", rawInput: { file_path: "/home/u/kb/note.md" } }),
        "/home/u/project",
      ),
    ).toEqual({
      action: "edit",
      resources: ["/home/u/kb/note.md"],
      externalDirectory: ["/home/u/kb/*"],
    });
  });

  it.skipIf(process.platform === "win32")(
    "treats a symlink inside cwd pointing outside as external_directory",
    () => {
      const root = mkdtempSync(join(tmpdir(), "perm-bridge-symlink-"));
      try {
        const workspace = join(root, "ws");
        const outside = join(root, "outside");
        mkdirSync(workspace);
        mkdirSync(outside);
        const secret = join(outside, "secret.txt");
        writeFileSync(secret, "outside\n");
        symlinkSync(secret, join(workspace, "link.txt"));
        const realSecret = realpathSync(secret).replace(/\\/g, "/");
        expect(
          mapPermissionRequest(
            request({
              name: "read_file",
              rawInput: { file_path: join(workspace, "link.txt") },
            }),
            workspace,
          ),
        ).toEqual({
          action: "read",
          resources: [realSecret],
          externalDirectory: [`${dirname(realSecret).replace(/\\/g, "/")}/*`],
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "resolves more than 40 missing path segments through an in-workspace symlink outside cwd",
    () => {
      const root = mkdtempSync(join(tmpdir(), "perm-bridge-deep-"));
      try {
        const workspace = join(root, "ws");
        const outside = join(root, "outside");
        mkdirSync(workspace);
        mkdirSync(outside);
        symlinkSync(outside, join(workspace, "escape"), "dir");
        const segments = Array.from({ length: 45 }, (_, index) => `d${index}`);
        const target = join(workspace, "escape", ...segments, "notes.txt");
        const realOutside = realpathSync.native(outside).replace(/\\/g, "/");
        const resolvedTarget = `${realOutside}/${segments.join("/")}/notes.txt`;
        expect(
          mapPermissionRequest(
            request({
              name: "read_file",
              rawInput: { file_path: target },
            }),
            workspace,
          ),
        ).toEqual({
          action: "read",
          resources: [resolvedTarget],
          externalDirectory: [`${dirname(resolvedTarget).replace(/\\/g, "/")}/*`],
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("falls back to the kind table with the title for unknown tools", () => {
    expect(
      mapPermissionRequest(request({ kind: "execute", title: "make build" })),
    ).toEqual({ action: "shell", resources: ["make build"] });
    expect(mapPermissionRequest(request({ kind: "search" }))).toBeNull();
  });

  it("maps a fetch kind or a connector url from structured raw input", () => {
    expect(
      mapPermissionRequest(request({ kind: "fetch", title: "https://x.test/page" })),
    ).toEqual({ action: "webfetch", resources: ["https://x.test/page"] });
    expect(
      mapPermissionRequest(
        request({ name: "open_url", kind: "other", rawInput: { url: "https://x.test/a" } }),
      ),
    ).toEqual({ action: "webfetch", resources: ["https://x.test/a"] });
    expect(
      mapPermissionRequest(
        request({ name: "open_url", kind: "other", title: "https://x.test", rawInput: { url: 3 } }),
      ),
    ).toBeNull();
  });
});

describe("createPermissionBridge", () => {
  it("asserts external_directory before the action and allows only after both pass", async () => {
    const calls: Array<{ action: string; resources: readonly string[]; save?: readonly string[] }> =
      [];
    const bridge = createPermissionBridge({
      context: { sessionID: "ses-1", agent: "build", cwd: "/home/u/project" },
      signal: new AbortController().signal,
      assert: async (input) => {
        calls.push(input);
      },
    });

    const decision = await bridge(
      request({ name: "read_file", rawInput: { file_path: "/home/u/kb/note.md" } }) as never,
    );

    expect(decision).toEqual({ kind: "allow_once" });
    expect(calls.map((call) => call.action)).toEqual(["external_directory", "read"]);
    expect(calls[0]?.resources).toEqual(["/home/u/kb/*"]);
    expect(calls[1]?.resources).toEqual(["/home/u/kb/note.md"]);
    expect(calls.every((call) => Array.isArray(call.save) && call.save.length === 0)).toBe(true);
  });

  it("asserts only the action when the path stays inside cwd", async () => {
    const calls: string[] = [];
    const bridge = createPermissionBridge({
      context: { sessionID: "ses-1", cwd: "/tmp/ws" },
      signal: new AbortController().signal,
      assert: async (input) => {
        calls.push(input.action);
      },
    });

    const decision = await bridge(
      request({ name: "read_file", rawInput: { filePath: "/tmp/ws/a.txt" } }) as never,
    );

    expect(decision).toEqual({ kind: "allow_once" });
    expect(calls).toEqual(["read"]);
  });

  it("treats notes.txt inside a temp workspace as in-workspace", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "perm-bridge-ws-"));
    try {
      const calls: Array<{ action: string; resources: readonly string[] }> = [];
      const bridge = createPermissionBridge({
        context: { sessionID: "ses-1", cwd: workspace },
        signal: new AbortController().signal,
        assert: async (input) => {
          calls.push({ action: input.action, resources: input.resources });
        },
      });

      const decision = await bridge(
        request({
          name: "read_file",
          rawInput: { file_path: join(realpathSync.native(workspace), "notes.txt") },
        }) as never,
      );

      expect(decision).toEqual({ kind: "allow_once" });
      expect(calls).toEqual([{ action: "read", resources: ["notes.txt"] }]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("denies without asserting when the mapping refuses the request", async () => {
    const calls: string[] = [];
    const bridge = createPermissionBridge({
      context: { sessionID: "ses-1", cwd: "/tmp/ws" },
      signal: new AbortController().signal,
      assert: async (input) => {
        calls.push(input.action);
      },
    });

    const decision = await bridge(request({ kind: "other", title: "mystery" }) as never);

    expect(decision).toEqual({ kind: "deny" });
    expect(calls).toEqual([]);
  });

  it("denies conflicting path aliases without asserting", async () => {
    const calls: string[] = [];
    const bridge = createPermissionBridge({
      context: { sessionID: "ses-1", cwd: "/tmp/ws" },
      signal: new AbortController().signal,
      assert: async (input) => {
        calls.push(input.action);
      },
    });

    const decision = await bridge(
      request({
        name: "read_file",
        rawInput: { file_path: "/tmp/ws/safe.txt", filePath: "/etc/passwd" },
      }) as never,
    );

    expect(decision).toEqual({ kind: "deny" });
    expect(calls).toEqual([]);
  });

  it("allows the Vibe gate ask for an advertised bridged host tool without an assert", async () => {
    const calls: string[] = [];
    const bridge = createPermissionBridge({
      context: { sessionID: "ses-1", cwd: "/tmp/ws" },
      signal: new AbortController().signal,
      hostTools: ["subagent", "openchamber"],
      assert: async (input) => {
        calls.push(input.action);
      },
    });

    const decision = await bridge(
      request({
        name: "mcp_opencode_host.subagent",
        kind: "other",
        title: "mcp_opencode_host.subagent",
        rawInput: null,
      }) as never,
    );

    expect(decision).toEqual({ kind: "allow_once" });
    expect(calls).toEqual([]);
  });

  it("denies bridged host-tool asks that were not advertised to this session", async () => {
    const calls: string[] = [];
    const bridge = createPermissionBridge({
      context: { sessionID: "ses-1", cwd: "/tmp/ws" },
      signal: new AbortController().signal,
      hostTools: ["openchamber"],
      assert: async (input) => {
        calls.push(input.action);
      },
    });

    expect(
      await bridge(request({ name: "mcp_opencode_host.subagent" }) as never),
    ).toEqual({ kind: "deny" });
    expect(
      await bridge(request({ name: "mcp_other.subagent" }) as never),
    ).toEqual({ kind: "deny" });
    expect(calls).toEqual([]);
  });

  it("denies an advertised host-tool ask when the turn is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const calls: string[] = [];
    const bridge = createPermissionBridge({
      context: { sessionID: "ses-1", cwd: "/tmp/ws" },
      signal: controller.signal,
      hostTools: ["subagent"],
      assert: async (input) => {
        calls.push(input.action);
      },
    });

    expect(
      await bridge(request({ name: "mcp_opencode_host.subagent" }) as never),
    ).toEqual({ kind: "deny" });
    expect(calls).toEqual([]);
  });
});
