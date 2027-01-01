import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_STARTUP_TIMEOUT_MS,
  readSettingsFile,
  resolveOptions,
  settingsPath,
} from "../../src/settings.js";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vibe-settings-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeSettings(body: string): string {
  const path = join(dir, "vibe-agent.json");
  writeFileSync(path, body);
  return path;
}

describe("readSettingsFile", () => {
  it("missing file is defaults and says nothing", () => {
    expect(readSettingsFile(join(dir, "nope.json"))).toEqual({ settings: {}, warnings: [] });
  });

  it("decodes valid entries and warns once per bad or unknown entry", () => {
    const path = writeSettings(
      JSON.stringify({
        concurrency: 3,
        thinking: "high",
        thinkingByModel: { "fake-model-a": "low", other: null },
        bogusKey: 1,
        idleTimeoutMinutes: "soon",
        allowPayg: "yes",
      }),
    );
    const { settings, warnings } = readSettingsFile(path);
    expect(settings.concurrency).toBe(3);
    expect(settings.thinking).toBe("high");
    expect(settings.thinkingByModel).toEqual({ "fake-model-a": "low", other: null });
    expect(settings.idleTimeoutMinutes).toBeUndefined();
    expect(settings.allowPayg).toBeUndefined();
    expect(warnings).toHaveLength(3);
    expect(warnings.join(" ")).toContain("bogusKey");
  });

  it("refuses a half-valid thinkingByModel whole", () => {
    const path = writeSettings(JSON.stringify({ thinkingByModel: { a: "low", b: 3 } }));
    const { settings, warnings } = readSettingsFile(path);
    expect(settings.thinkingByModel).toBeUndefined();
    expect(warnings[0]).toContain("refused whole");
  });

  it("unreadable and malformed files warn without throwing", () => {
    expect(readSettingsFile(writeSettings("{not json")).warnings[0]).toContain("not valid JSON");
    expect(readSettingsFile(writeSettings("[1,2]")).warnings[0]).toContain("JSON object");
  });

  it("validates the v0.4.0 keys and ignores bad types with one warning each", () => {
    const path = writeSettings(
      JSON.stringify({
        bridgeBinary: "/opt/node/bin/node",
        hostTools: ["question"],
        prestart: true,
        idleTimeout: 7,
        allowPayg: false,
        thinking: null,
      }),
    );
    const { settings, warnings } = readSettingsFile(path);
    expect(warnings).toEqual([]);
    expect(settings).toMatchObject({
      bridgeBinary: "/opt/node/bin/node",
      hostTools: ["question"],
      prestart: true,
      idleTimeout: 7,
      allowPayg: false,
      thinking: null,
    });

    const badPath = writeSettings(
      JSON.stringify({
        bridgeBinary: 3,
        hostTools: ["ok", 4],
        prestart: "yes",
        idleTimeout: "later",
        startupTimeoutMs: 0,
      }),
    );
    const bad = readSettingsFile(badPath);
    expect(bad.settings).toEqual({});
    expect(bad.warnings).toHaveLength(5);
    expect(bad.warnings.join(" ")).toContain("bridgeBinary");
    expect(bad.warnings.join(" ")).toContain("hostTools");
    expect(bad.warnings.join(" ")).toContain("prestart");
    expect(bad.warnings.join(" ")).toContain("idleTimeout");
    expect(bad.warnings.join(" ")).toContain("startupTimeoutMs");
  });

  it("ignores the removed containment key with one warning and keeps the rest", () => {
    const path = writeSettings(JSON.stringify({ containment: "job", allowPayg: false }));
    const { settings, warnings } = readSettingsFile(path);
    expect(settings).toEqual({ allowPayg: false });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('unknown key "containment"');
  });

  it("defaults startupTimeoutMs to 45 s and accepts a positive value from file or plugin options", () => {
    expect(DEFAULT_STARTUP_TIMEOUT_MS).toBe(45_000);
    expect(resolveOptions({}, {}).options.startupTimeoutMs).toBe(45_000);
    const path = writeSettings(JSON.stringify({ startupTimeoutMs: 900 }));
    expect(readSettingsFile(path).settings.startupTimeoutMs).toBe(900);
    const resolved = resolveOptions({ startupTimeoutMs: 1200 }, {});
    expect(resolved.warnings).toEqual([]);
    expect(resolved.options.startupTimeoutMs).toBe(1200);
    const fileWins = resolveOptions(
      { startupTimeoutMs: 1200 },
      { startupTimeoutMs: 700 },
      "/cfg/vibe-agent.json",
    );
    expect(fileWins.options.startupTimeoutMs).toBe(700);
  });
});

describe("settingsPath", () => {
  it("uses OPENCODE_CONFIG_DIR, else XDG_CONFIG_HOME/opencode, else ~/.config/opencode", () => {
    expect(settingsPath({ OPENCODE_CONFIG_DIR: join(dir, "explicit") }, "/home/u")).toBe(
      join(dir, "explicit", "vibe-agent.json"),
    );
    expect(settingsPath({ XDG_CONFIG_HOME: join(dir, "xdg") }, "/home/u")).toBe(
      join(dir, "xdg", "opencode", "vibe-agent.json"),
    );
    expect(settingsPath({}, "/home/u")).toBe(
      join("/home/u", ".config", "opencode", "vibe-agent.json"),
    );
  });
});

describe("resolveOptions", () => {
  it("file wins for shared keys; file-only plugin options are refused by name", () => {
    const { options, warnings } = resolveOptions(
      {
        concurrency: 5,
        thinking: "low",
        allowPayg: true,
        thinkingByModel: { "fake-model-a": "low" },
        hostTools: ["question"],
      },
      { concurrency: 3, thinking: "high", allowPayg: false },
      "/cfg/vibe-agent.json",
    );
    expect(options.concurrency).toBe(3);
    expect(options.thinking).toBe("high");
    expect(options.allowPayg).toBe(false);
    expect(options.thinkingByModel).toBeUndefined();
    expect(options.hostTools).toBeUndefined();
    expect(warnings).toHaveLength(4);
    expect(warnings.join(" ")).toContain("/cfg/vibe-agent.json");
    expect(warnings.join(" ")).toContain("vibe-agent.json");
    expect(warnings.join(" ")).toContain("hostTools");
  });

  it("accepts prestart and idleTimeout from either source; file wins", () => {
    const fromPlugin = resolveOptions({ prestart: false, idleTimeout: 4 }, {});
    expect(fromPlugin.warnings).toEqual([]);
    expect(fromPlugin.options).toMatchObject({
      prestart: false,
      idleTimeout: 4,
      idleTimeoutMs: 240_000,
    });

    const fromFile = resolveOptions(
      { prestart: true, idleTimeout: 9 },
      { hostTools: ["file-tool"], prestart: false, idleTimeout: 2 },
      "/cfg/vibe-agent.json",
    );
    expect(fromFile.warnings).toEqual([]);
    expect(fromFile.options).toMatchObject({
      hostTools: ["file-tool"],
      prestart: false,
      idleTimeout: 2,
      idleTimeoutMs: 120_000,
    });
  });

  it("ignores binary, args and bridgeBinary from opencode.json and accepts them from vibe-agent.json", () => {
    const binary = join(dir, "vibe-acp");
    writeFileSync(binary, "");
    // What a cloned project's opencode.json could try to inject.
    const shared = { binary, args: ["--project"], bridgeBinary: "/project/node" };

    const ignored = resolveOptions(shared, {}, "/cfg/vibe-agent.json");
    expect(ignored.options.binary).toBeUndefined();
    expect(ignored.options.args).toBeUndefined();
    expect(ignored.options.bridgeBinary).toBeUndefined();
    expect(ignored.warnings).toEqual(
      ["binary", "args", "bridgeBinary"].map(
        (key) => `plugin option "${key}" is ignored; set it in /cfg/vibe-agent.json instead`,
      ),
    );

    // A wrongly typed project value is refused once, not also type-checked.
    expect(resolveOptions({ args: "nope" }, {}, "/cfg/vibe-agent.json").warnings).toHaveLength(1);

    const path = writeSettings(
      JSON.stringify({ binary, args: ["--user"], bridgeBinary: "/user/node" }),
    );
    const file = readSettingsFile(path);
    expect(file.warnings).toEqual([]);
    const accepted = resolveOptions(shared, file.settings, path);
    expect(accepted.options).toMatchObject({
      binary,
      args: ["--user"],
      bridgeBinary: "/user/node",
    });
    expect(accepted.warnings).toHaveLength(3);
  });

  it("refuses hostTools in plugin options and accepts it only from vibe-agent.json", () => {
    const fromPlugin = resolveOptions({ hostTools: ["question"] }, {});
    expect(fromPlugin.options.hostTools).toBeUndefined();
    expect(fromPlugin.warnings).toHaveLength(1);
    expect(fromPlugin.warnings[0]).toContain("hostTools");
    expect(fromPlugin.warnings[0]).toContain("vibe-agent.json");

    const fromFile = resolveOptions(
      { hostTools: ["plugin-tool"] },
      { hostTools: ["file-tool"] },
      "/cfg/vibe-agent.json",
    );
    expect(fromFile.options.hostTools).toEqual(["file-tool"]);
    expect(fromFile.warnings).toHaveLength(1);
    expect(fromFile.warnings[0]).toContain("hostTools");
  });

  it("defaults concurrency, prestart true and idleTimeout 5 minutes, and maps disable values", () => {
    const defaults = resolveOptions({}, {}).options;
    expect(defaults.concurrency).toBe(2);
    expect(defaults.prestart).toBe(true);
    expect(defaults.idleTimeout).toBe(5);
    expect(defaults.idleTimeoutMs).toBe(300_000);
    expect(
      resolveOptions({ idleTimeoutMinutes: 2 }, {}).options.idleTimeoutMs,
    ).toBe(120_000);
    expect(resolveOptions({ idleTimeoutMinutes: false }, {}).options.idleTimeoutMs).toBe(0);
    expect(resolveOptions({ idleTimeout: 0 }, {}).options.idleTimeoutMs).toBe(0);
    expect(resolveOptions({ idleTimeout: false }, {}).options.idleTimeoutMs).toBe(0);
    expect(resolveOptions({ prestart: false }, {}).options.prestart).toBe(false);
    expect(resolveOptions({}, { prestart: false, idleTimeout: false }).options).toMatchObject({
      prestart: false,
      idleTimeout: false,
      idleTimeoutMs: 0,
    });
  });

  it("passes optional pass-through settings with file precedence and ignores invalid values", () => {
    const cases = [
      {
        key: "promptIdleTimeoutMs",
        plugin: { promptIdleTimeoutMs: 60_000 },
        file: { promptIdleTimeoutMs: 900_000 },
        invalid: { promptIdleTimeoutMs: 0 },
        expectedPlugin: 60_000,
        expectedFile: 900_000,
      },
      {
        key: "elicitationUnseenGraceMs",
        plugin: { elicitationUnseenGraceMs: 8_000 },
        file: { elicitationUnseenGraceMs: 30_000 },
        invalid: { elicitationUnseenGraceMs: -1 },
        expectedPlugin: 8_000,
        expectedFile: 30_000,
      },
      {
        key: "elicitationTransport",
        plugin: { elicitationTransport: "plugin" as const },
        file: { elicitationTransport: "loopback" as const },
        invalid: { elicitationTransport: "pigeon" },
        expectedPlugin: "plugin",
        expectedFile: "loopback",
      },
    ] as const;

    for (const testCase of cases) {
      const fromPlugin = resolveOptions(testCase.plugin, {});
      expect(fromPlugin.options[testCase.key]).toBe(testCase.expectedPlugin);
      const fileWins = resolveOptions(testCase.plugin, testCase.file);
      expect(fileWins.options[testCase.key]).toBe(testCase.expectedFile);
      expect(resolveOptions({}, {}).options[testCase.key]).toBeUndefined();
      const invalid = resolveOptions(testCase.invalid, {});
      expect(invalid.options[testCase.key]).toBeUndefined();
      expect(invalid.warnings.join(" ")).toContain(testCase.key);
    }

    const path = writeSettings(JSON.stringify({ promptIdleTimeoutMs: "soon" }));
    expect(readSettingsFile(path).settings.promptIdleTimeoutMs).toBeUndefined();
  });

  it("ignores a binary that is not an existing absolute file, with a warning", () => {
    const { options, warnings } = resolveOptions({}, { binary: "relative/vibe-acp" });
    expect(options.binary).toBeUndefined();
    expect(warnings.join(" ")).toContain("not an existing absolute file");
  });
});
