import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionUpdateEvent } from "vibe-acp-client/vibe";
import {
  TurnTrace,
  classifySessionUpdate,
  isNonEmptyTextUpdate,
  isPerfRecord,
  parsePerfRecordLine,
  perfTraceConfigFromEnv,
  type TurnPerfInput,
} from "../../src/turn-trace.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibe-perf-trace-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sampleTurnPerf(overrides: Partial<TurnPerfInput> = {}): TurnPerfInput {
  return {
    kind: "turn",
    path: "persistent",
    reason: "created_initial",
    outcome: "ok",
    spareState: "warming_bypassed_match",
    replacementSpareTriggered: false,
    sessionOpenKind: "create",
    semaphoreWaitMs: 0.1,
    queueWaitMs: 0.2,
    storeLoadMs: 1.5,
    childSpawnInitMs: 120.4,
    sessionOpenMs: 12.3,
    agentResetWrites: 0,
    modelWrites: 1,
    thinkingWrites: 1,
    configWriteMs: 22.1,
    allowanceCheckCount: 1,
    allowanceCheckMs: 15.2,
    preDispatchPersistMs: 2.3,
    promptDispatchToFirstEventMs: 10.5,
    firstEventCategory: "thought",
    promptDispatchToFirstTextMs: 25.4,
    firstTextToForwardMs: 0.3,
    promptDispatchToDoneMs: 40.2,
    postSettlePersistMs: 1.8,
    totalMs: 216.1,
    ...overrides,
  };
}

describe("opt-in performance trace", () => {
  it("stays disabled by default and parses VIBE_ACP_PERF_TRACE modes", () => {
    expect(perfTraceConfigFromEnv({})).toEqual({ perfEnabled: false });
    expect(perfTraceConfigFromEnv({ VIBE_ACP_PERF_TRACE: "" })).toEqual({ perfEnabled: false });
    expect(perfTraceConfigFromEnv({ VIBE_ACP_PERF_TRACE: "0" })).toEqual({ perfEnabled: false });
    expect(perfTraceConfigFromEnv({ VIBE_ACP_PERF_TRACE: "false" })).toEqual({
      perfEnabled: false,
    });
    expect(perfTraceConfigFromEnv({ VIBE_ACP_PERF_TRACE: "off" })).toEqual({
      perfEnabled: false,
    });
    expect(perfTraceConfigFromEnv({ VIBE_ACP_PERF_TRACE: "1" })).toEqual({ perfEnabled: true });
    expect(perfTraceConfigFromEnv({ VIBE_ACP_PERF_TRACE: "memory" })).toEqual({
      perfEnabled: true,
    });
    expect(perfTraceConfigFromEnv({ VIBE_ACP_PERF_TRACE: "/tmp/perf.jsonl" })).toEqual({
      perfEnabled: true,
      perfPath: "/tmp/perf.jsonl",
    });

    const trace = new TurnTrace();
    expect(trace.perfEnabled).toBe(false);
    expect(trace.recordPerf(sampleTurnPerf())).toBeNull();
    expect(trace.listPerf()).toEqual([]);
  });

  it("validates strict fixed-vocabulary perf records and rejects sensitive extra keys", () => {
    const trace = new TurnTrace({ perfEnabled: true });
    const setup = trace.recordPerf({
      kind: "setup",
      discoveryKind: "ok",
      formsMs: 1.2,
      bridgeMs: 0,
      discoveryMs: 42.3,
      catalogPublishMs: 2.1,
      totalMs: 45.6,
    });
    const spare = trace.recordPerf({
      kind: "spare",
      event: "warm_ready",
      durationMs: 112.7,
    });
    const turn = trace.recordPerf(sampleTurnPerf());

    expect(setup).not.toBeNull();
    expect(spare).not.toBeNull();
    expect(turn).not.toBeNull();
    expect(isPerfRecord(setup)).toBe(true);
    expect(isPerfRecord(spare)).toBe(true);
    expect(isPerfRecord(turn)).toBe(true);

    expect(isPerfRecord({ ...turn, prompt: "secret prompt" })).toBe(false);
    expect(isPerfRecord({ ...turn, sessionID: "ses-123" })).toBe(false);
    expect(isPerfRecord({ ...turn, cwd: "/home/user/repo" })).toBe(false);
    expect(isPerfRecord({ ...turn, modelId: "devstral" })).toBe(false);
    expect(isPerfRecord({ ...turn, totalMs: -1 })).toBe(false);
    expect(parsePerfRecordLine("{\"torn\":")).toBeNull();
    expect(parsePerfRecordLine(JSON.stringify(turn))).toEqual(turn);
  });

  it("writes perf JSONL fail-open and leaves VIBE_ACP_DEBUG records untouched", async () => {
    const dir = tempDir();
    const debugPath = join(dir, "debug.jsonl");
    const perfPath = join(dir, "perf.jsonl");
    const warnings: string[] = [];

    const trace = new TurnTrace({
      path: debugPath,
      perfPath,
      onWarning: (message) => warnings.push(message),
    });
    trace.record({ reason: "created_initial", outcome: "ok", durationMs: 250 });
    trace.recordPerf(sampleTurnPerf());
    await trace.flush();

    expect(warnings).toEqual([]);
    const debugLines = readFileSync(debugPath, "utf8").trim().split("\n");
    const perfLines = readFileSync(perfPath, "utf8").trim().split("\n");
    expect(debugLines).toHaveLength(1);
    expect(Object.keys(JSON.parse(debugLines[0] ?? "{}")).sort()).toEqual([
      "durationBucket",
      "outcome",
      "reason",
      "seq",
      "v",
    ]);
    expect(perfLines).toHaveLength(1);
    expect(parsePerfRecordLine(perfLines[0] ?? "")).not.toBeNull();

    const relWarnings: string[] = [];
    const relative = new TurnTrace({
      perfPath: "relative/perf.jsonl",
      onWarning: (message) => relWarnings.push(message),
    });
    relative.recordPerf(sampleTurnPerf());
    relative.recordPerf(sampleTurnPerf());
    expect(relWarnings).toHaveLength(1);
    expect(relative.listPerf()).toHaveLength(2);

    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "x", "utf8");
    const ioWarnings: string[] = [];
    const unwritable = new TurnTrace({
      perfPath: join(blocker, "perf.jsonl"),
      onWarning: (message) => ioWarnings.push(message),
    });
    expect(() => unwritable.recordPerf(sampleTurnPerf())).not.toThrow();
    unwritable.recordPerf(sampleTurnPerf());
    expect(ioWarnings).toHaveLength(1);
    await unwritable.flush();
  });

  it("distinguishes non-text ACP events and empty chunks from first non-empty text", () => {
    const asEvent = (update: Record<string, unknown>): SessionUpdateEvent =>
      ({ sessionId: "sess-1", update }) as unknown as SessionUpdateEvent;

    const thought = asEvent({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "reasoning..." },
    });
    const emptyText = asEvent({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "" },
    });
    const realText = asEvent({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Hello" },
    });
    const configEcho = asEvent({
      sessionUpdate: "config_option_update",
      configOptions: [],
    });

    expect(classifySessionUpdate(thought)).toBe("thought");
    expect(isNonEmptyTextUpdate(thought)).toBe(false);
    expect(classifySessionUpdate(emptyText)).toBe("text");
    expect(isNonEmptyTextUpdate(emptyText)).toBe(false);
    expect(classifySessionUpdate(realText)).toBe("text");
    expect(isNonEmptyTextUpdate(realText)).toBe(true);
    expect(classifySessionUpdate(configEcho)).toBe("config_option_update");
    expect(isNonEmptyTextUpdate(configEcho)).toBe(false);
  });
});
