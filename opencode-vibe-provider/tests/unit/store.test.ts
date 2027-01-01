/**
 * FileSessionStore concurrency (N3): the read/merge/write/rename sequence
 * runs under an exclusive lockfile, so two processes saving at once keep
 * both writers' rows. In-process tests pin the lock semantics (live-holder
 * timeout, stale steal, tombstones, leftovers); the two-process tests run
 * real `node` children against the built store and kill a lock holder
 * mid-loop to prove dead-holder recovery.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FileSessionStore, MemorySessionStore, type SessionRow } from "../../src/store.js";

const PROVIDER_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST_STORE = join(PROVIDER_ROOT, "dist", "store.js");
const SRC_STORE = join(PROVIDER_ROOT, "src", "store.ts");

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibe-agent-store-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function row(sessionID: string): SessionRow {
  return {
    v: 1,
    sessionID,
    vibeSessionId: `vibe-${sessionID}`,
    cwd: "/tmp",
    modelId: "test-model",
    thinking: null,
    deliveredFingerprints: [],
    deliveredImages: [],
    messages: 0,
  };
}

function ids(rows: readonly SessionRow[]): string[] {
  return rows.map((entry) => entry.sessionID).sort();
}

function leftovers(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock"));
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  if (typeof child.pid !== "number") throw new Error("could not obtain a dead pid");
  return child.pid;
}

describe("FileSessionStore Windows lock retry", () => {
  it("recovers from transient EPERM/EACCES/EBUSY lock opens", () => {
    const dir = tempDir();
    const path = join(dir, "sessions.json");
    const lockPath = `${path}.lock`;
    const failures = [
      Object.assign(new Error("simulated EPERM"), { code: "EPERM" }),
      Object.assign(new Error("simulated EACCES"), { code: "EACCES" }),
      Object.assign(new Error("simulated EBUSY"), { code: "EBUSY" }),
    ];
    let attempts = 0;
    const store = new FileSessionStore(path, { lockWaitMs: 1_000 }, {
      platform: "win32",
      writeLock: (candidate, contents) => {
        attempts += 1;
        const failure = failures.shift();
        if (failure !== undefined) throw failure;
        writeFileSync(candidate, contents, { encoding: "utf8", flag: "wx" });
      },
    });

    store.save([row("ses-a")]);

    expect(attempts).toBe(4);
    expect(ids(new FileSessionStore(path).load())).toEqual(["ses-a"]);
    expect(existsSync(lockPath)).toBe(false);
    expect(leftovers(dir)).toEqual([]);
  });

  it("fails closed after bounded Windows lock-open retries on permanent errors", () => {
    const dir = tempDir();
    const path = join(dir, "sessions.json");
    new FileSessionStore(path).save([row("ses-keep")]);
    const failure = Object.assign(new Error("simulated permanent EPERM"), { code: "EPERM" });
    let attempts = 0;
    const store = new FileSessionStore(path, { lockWaitMs: 200, lockStaleMs: 60_000 }, {
      platform: "win32",
      writeLock: () => {
        attempts += 1;
        throw failure;
      },
    });

    const started = Date.now();
    let caught: unknown;
    try {
      store.save([row("ses-new")]);
    } catch (error) {
      caught = error;
    }
    const elapsedMs = Date.now() - started;

    expect(caught).toBe(failure);
    expect(attempts).toBeGreaterThan(1);
    expect(elapsedMs).toBeGreaterThanOrEqual(180);
    expect(elapsedMs).toBeLessThan(2_000);
    expect(ids(new FileSessionStore(path).load())).toEqual(["ses-keep"]);
    expect(leftovers(dir)).toEqual([]);
  });

  it("does not retry lock opens on POSIX or non-transient Windows errors", () => {
    for (const scenario of [
      { platform: "linux" as const, code: "EPERM" },
      { platform: "win32" as const, code: "ENOENT" },
    ]) {
      const dir = tempDir();
      const path = join(dir, "sessions.json");
      const failure = Object.assign(new Error(`simulated ${scenario.code}`), {
        code: scenario.code,
      });
      let attempts = 0;
      const store = new FileSessionStore(path, { lockWaitMs: 1_000 }, {
        platform: scenario.platform,
        writeLock: () => {
          attempts += 1;
          throw failure;
        },
      });

      let caught: unknown;
      try {
        store.save([row("ses-fail")]);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBe(failure);
      expect(attempts).toBe(1);
      expect(leftovers(dir)).toEqual([]);
    }
  });

  it("never steals a live lock while retrying a transient Windows open error", () => {
    const dir = tempDir();
    const path = join(dir, "sessions.json");
    const lockPath = `${path}.lock`;
    const liveLock = `${process.pid}\nlive-token\n`;
    writeFileSync(lockPath, liveLock, "utf8");
    let attempts = 0;
    const store = new FileSessionStore(path, { lockWaitMs: 150, lockStaleMs: 60_000 }, {
      platform: "win32",
      writeLock: (candidate, contents) => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("simulated EPERM"), { code: "EPERM" });
        }
        writeFileSync(candidate, contents, { encoding: "utf8", flag: "wx" });
      },
    });

    let caught: unknown;
    try {
      store.save([row("ses-a")]);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/timed out/);
    expect(attempts).toBeGreaterThan(1);
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toBe(liveLock);
    expect(existsSync(path)).toBe(false);
  });
});

describe("FileSessionStore Windows rename retry", () => {
  it("recovers from transient EPERM/EACCES/EBUSY rename failures", () => {
    const dir = tempDir();
    const path = join(dir, "sessions.json");
    new FileSessionStore(path).save([row("ses-keep")]);
    const failures = [
      Object.assign(new Error("simulated EPERM"), { code: "EPERM" }),
      Object.assign(new Error("simulated EACCES"), { code: "EACCES" }),
      Object.assign(new Error("simulated EBUSY"), { code: "EBUSY" }),
    ];
    let attempts = 0;
    const store = new FileSessionStore(path, {}, {
      platform: "win32",
      rename: (from, to) => {
        attempts += 1;
        const failure = failures.shift();
        if (failure !== undefined) throw failure;
        renameSync(from, to);
      },
    });

    store.save([row("ses-new")]);

    expect(attempts).toBe(4);
    expect(ids(new FileSessionStore(path).load())).toEqual(["ses-keep", "ses-new"]);
    expect(leftovers(dir)).toEqual([]);
  });

  it("fails immediately on POSIX and on non-transient Windows errors", () => {
    for (const scenario of [
      { platform: "linux" as const, code: "EPERM" },
      { platform: "win32" as const, code: "ENOENT" },
    ]) {
      const dir = tempDir();
      const path = join(dir, "sessions.json");
      const failure = Object.assign(new Error(`simulated ${scenario.code}`), {
        code: scenario.code,
      });
      let attempts = 0;
      const store = new FileSessionStore(path, {}, {
        platform: scenario.platform,
        rename: () => {
          attempts += 1;
          throw failure;
        },
      });

      let caught: unknown;
      try {
        store.save([row("ses-fail")]);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBe(failure);
      expect(attempts).toBe(1);
      expect(leftovers(dir)).toEqual([]);
    }
  });

  it("bounds a permanent Windows rename failure and cleans up tmp and lock files", () => {
    const dir = tempDir();
    const path = join(dir, "sessions.json");
    new FileSessionStore(path).save([row("ses-keep")]);
    const failure = Object.assign(new Error("simulated permanent EPERM"), { code: "EPERM" });
    let attempts = 0;
    const store = new FileSessionStore(path, {}, {
      platform: "win32",
      renameRetryWindowMs: 80,
      rename: () => {
        attempts += 1;
        throw failure;
      },
    });

    const started = Date.now();
    let caught: unknown;
    try {
      store.save([row("ses-new")]);
    } catch (error) {
      caught = error;
    }
    const elapsedMs = Date.now() - started;

    expect(caught).toBe(failure);
    expect(attempts).toBeGreaterThan(1);
    expect(elapsedMs).toBeGreaterThanOrEqual(60);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(ids(new FileSessionStore(path).load())).toEqual(["ses-keep"]);
    expect(leftovers(dir)).toEqual([]);
  });
});

describe("FileSessionStore lock semantics (N3)", () => {
  it("round-trips rows, honors tombstones and leaves no tmp/lock files", () => {
    const path = join(tempDir(), "sessions.json");
    const store = new FileSessionStore(path);
    store.save([row("ses-a"), row("ses-b")]);
    expect(ids(store.load())).toEqual(["ses-a", "ses-b"]);

    // Tombstone wins over the on-disk copy, and a second store instance
    // (the other-process shape) merges instead of replacing.
    new FileSessionStore(path).save([row("ses-c")], ["ses-a"]);
    expect(ids(store.load())).toEqual(["ses-b", "ses-c"]);

    const leftovers = readdirSync(dirname(path)).filter(
      (name) => name.endsWith(".tmp") || name.endsWith(".lock"),
    );
    expect(leftovers).toEqual([]);
  });

  it("steals a stale lock left by a dead holder", () => {
    const path = join(tempDir(), "sessions.json");
    const lockPath = `${path}.lock`;
    writeFileSync(lockPath, `${deadPid()}\nstale-token\n`, "utf8");
    const longAgo = new Date(Date.now() - 60_000);
    utimesSync(lockPath, longAgo, longAgo);

    const store = new FileSessionStore(path, { lockWaitMs: 2_000 });
    store.save([row("ses-a")]);

    expect(ids(store.load())).toEqual(["ses-a"]);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("fails closed (and writes nothing) while a live holder owns the lock", () => {
    const path = join(tempDir(), "sessions.json");
    const store = new FileSessionStore(path, { lockWaitMs: 150, lockStaleMs: 60_000 });
    store.save([row("ses-keep")]);

    // Fresh lockfile naming this live process: never stealable in-window.
    writeFileSync(`${path}.lock`, `${process.pid}\nother-token\n`, "utf8");
    expect(() => store.save([row("ses-new")])).toThrow(/timed out/);
    expect(ids(new FileSessionStore(path).load())).toEqual(["ses-keep"]);

    rmSync(`${path}.lock`);
    store.save([row("ses-new")]);
    expect(ids(store.load())).toEqual(["ses-keep", "ses-new"]);
  });

  it("does not instantly steal an unparseable fresh lockfile", () => {
    const path = join(tempDir(), "sessions.json");
    writeFileSync(`${path}.lock`, "", "utf8");
    const store = new FileSessionStore(path, { lockWaitMs: 150 });
    expect(() => store.save([row("ses-a")])).toThrow(/timed out/);
  });
});

describe("FileSessionStore bounds and validation", () => {
  it("creates a missing parent directory before locking", () => {
    const path = join(tempDir(), "nested", "config", "sessions.json");
    const store = new FileSessionStore(path);
    expect(() => store.save([row("ses-a")])).not.toThrow();
    expect(ids(new FileSessionStore(path).load())).toEqual(["ses-a"]);
    expect(statSync(dirname(path)).isDirectory()).toBe(true);
  });

  it("evicts oldest rows so the store never exceeds its load limit", () => {
    const path = join(tempDir(), "sessions.json");
    const rows = Array.from({ length: 50 }, (_, index) => ({
      ...row(`ses-${String(index).padStart(2, "0")}`),
      deliveredFingerprints: Array.from({ length: 400 }, () => "f".repeat(64)),
    }));
    new FileSessionStore(path).save(rows);

    expect(statSync(path).size).toBeLessThanOrEqual(1024 * 1024);
    const loaded = new FileSessionStore(path).load();
    expect(loaded.length).toBeGreaterThan(0);
    expect(loaded.length).toBeLessThan(50);
    expect(loaded.map((entry) => entry.sessionID)).toEqual(
      rows.slice(50 - loaded.length).map((entry) => entry.sessionID),
    );
  });

  it("drops malformed nested deliveredImages rows instead of throwing on load", () => {
    const path = join(tempDir(), "sessions.json");
    writeFileSync(
      path,
      JSON.stringify([
        row("ses-good"),
        { ...row("ses-null"), deliveredImages: [null] },
        {
          ...row("ses-bad-ref"),
          deliveredImages: [[{ sha256: 7, mediaType: "image/png", bytes: 1 }]],
        },
        {
          ...row("ses-flat"),
          deliveredImages: [{ sha256: "a".repeat(64), mediaType: "image/png", bytes: 1 }],
        },
      ]),
    );
    expect(ids(new FileSessionStore(path).load())).toEqual(["ses-good"]);
  });
});

describe("damaged session rows (C2)", () => {
  const FULL: SessionRow = {
    ...row("ses-full"),
    workspaceTrust: "trusted",
    thinking: "high",
    deliveredFingerprints: ["f"],
    deliveredImages: [[{ sha256: "a".repeat(64), mediaType: "image/png", bytes: 1 }]],
    messages: 1,
    baseline: { input: 1, output: 2 },
    spend: { usd: 0.5, reading: 0.5 },
    title: "t",
    claimedTitle: "c",
    journal: [{ id: "m1", covers: 1 }, { covers: 0 }],
    foreign: ["x"],
    pendingWakes: ["w1"],
    committedWakes: ["w2"],
    pendingForkCut: 1,
    pendingRevertCut: 0,
    updatedAt: 5,
  };

  function loaded(rows: readonly unknown[]): SessionRow[] {
    const path = join(tempDir(), "sessions.json");
    writeFileSync(path, JSON.stringify(rows));
    return new FileSessionStore(path).load();
  }

  it("loads a row with every field unchanged", () => {
    const inflight = { ...FULL, sessionID: "ses-inflight", inflight: INFLIGHT, updatedAt: 6 };
    const stale = { ...FULL, sessionID: "ses-stale", stale: true, updatedAt: 7 };
    expect(loaded([FULL, inflight, stale])).toEqual([FULL, inflight, stale]);
  });

  it.each([
    ["workspaceTrust", "yes"],
    ["baseline", { input: "1" }],
    ["spend", 3],
    ["title", 7],
    ["claimedTitle", null],
    ["journal", null],
    ["journal", [{ covers: -1 }]],
    ["foreign", 5],
    ["pendingWakes", [1]],
    ["committedWakes", {}],
    ["updatedAt", "now"],
  ])("keeps the session and leaves out a damaged %s (%j)", (field, value) => {
    const expected: Record<string, unknown> = { ...FULL };
    delete expected[field];
    expect(loaded([{ ...FULL, [field]: value }])).toEqual([expected]);
  });

  it.each([
    ["cwd", undefined],
    ["modelId", 1],
    ["thinking", 1],
    ["messages", "1"],
    ["deliveredFingerprints", [1]],
    ["pendingRevertCut", -1],
  ])("drops only the row whose %s is damaged (%j)", (field, value) => {
    expect(ids(loaded([{ ...FULL, [field]: value }, row("ses-good")]))).toEqual(["ses-good"]);
  });

  it.each([
    ["an empty marker", { inflight: {} }],
    ["a null marker", { inflight: null }],
    ["a marker with a bad count", { inflight: { ...INFLIGHT, messagesBefore: "0" } }],
    ["a damaged stale flag", { stale: "yes" }],
  ])("refuses the session instead of forgetting a delivery: %s", (_name, damage) => {
    const [only] = loaded([{ ...FULL, ...damage }]);
    expect(only).toEqual({ ...FULL, stale: true });
  });

  it("keeps a refused row when an unproven delivery sits in an otherwise damaged row", () => {
    const rows = loaded([
      { ...FULL, deliveredFingerprints: null, inflight: INFLIGHT },
      row("ses-good"),
    ]);
    expect(ids(rows)).toEqual(["ses-full", "ses-good"]);
    const kept = rows.find((entry) => entry.sessionID === "ses-full");
    expect(kept).toMatchObject({ stale: true, deliveredFingerprints: [], updatedAt: 5 });
    expect(kept?.inflight).toBeUndefined();
  });
});

const INFLIGHT = {
  deliveredFingerprints: ["f"],
  imageRefs: [],
  messagesBefore: 0,
  lastText: "go",
  seed: false,
};

function stamped(
  sessionID: string,
  updatedAt: number,
  extra: Partial<SessionRow> = {},
): SessionRow {
  return { ...row(sessionID), updatedAt, ...extra };
}

/** `count` rows, ses-00 oldest. */
function numbered(count: number): SessionRow[] {
  return Array.from({ length: count }, (_, i) =>
    stamped(`ses-${String(i).padStart(2, "0")}`, 100 + i),
  );
}

describe("session row retention (B3)", () => {
  it.each([
    ["file", () => new FileSessionStore(join(tempDir(), "sessions.json"))],
    ["memory", () => new MemorySessionStore()],
  ] as const)("keeps the 50 newest of 55 rows written one at a time (%s)", (_name, make) => {
    const store = make();
    for (const entry of numbered(55)) store.save([entry]);
    expect(ids(store.load())).toEqual(ids(numbered(55).slice(5)));
  });

  it("ranks by updatedAt rather than write order", () => {
    const store = new MemorySessionStore();
    // Neither the first nor the last 50 written are the newest 50.
    const rows = numbered(55);
    store.save([...rows.slice(20), ...rows.slice(0, 20)]);
    expect(ids(store.load())).toEqual(ids(rows.slice(5)));
  });

  it.each([
    ["file", () => new FileSessionStore(join(tempDir(), "sessions.json"))],
    ["memory", () => new MemorySessionStore()],
  ] as const)("never drops an inflight or stale row, however old (%s)", (_name, make) => {
    const store = make();
    store.save([
      stamped("ses-inflight", 1, { inflight: INFLIGHT }),
      stamped("ses-stale", 2, { stale: true }),
    ]);
    store.save(numbered(60));
    expect(ids(store.load())).toEqual(
      ids([row("ses-inflight"), row("ses-stale"), ...numbered(60).slice(12)]),
    );
  });

  it("evicts plain rows before an older inflight row at the byte ceiling", () => {
    const path = join(tempDir(), "sessions.json");
    const deliveredFingerprints = Array.from({ length: 400 }, () => "f".repeat(64));
    new FileSessionStore(path).save([
      stamped("ses-inflight", 1, { inflight: INFLIGHT, deliveredFingerprints }),
      ...numbered(49).map((entry) => ({ ...entry, deliveredFingerprints })),
    ]);
    const loaded = ids(new FileSessionStore(path).load());
    expect(loaded.length).toBeLessThan(50);
    expect(loaded).toContain("ses-inflight");
    expect(loaded).toContain("ses-48");
    expect(loaded).not.toContain("ses-00");
  });

  it("an eviction spares rows a peer moved on or left unproven", () => {
    const store = new MemorySessionStore();
    store.save([
      stamped("ses-same", 5),
      stamped("ses-moved", 9),
      stamped("ses-busy", 5, { inflight: INFLIGHT }),
    ]);
    store.save(
      [],
      [],
      ["ses-same", "ses-moved", "ses-busy"].map((sessionID) => ({ sessionID, updatedAt: 5 })),
    );
    expect(ids(store.load())).toEqual(["ses-busy", "ses-moved"]);
  });
});

describe("FileSessionStore unreadable store (B4)", () => {
  const failure = (code: string): Error =>
    Object.assign(new Error(`simulated ${code}`), { code });

  it("retries transient read errors", () => {
    const path = join(tempDir(), "sessions.json");
    new FileSessionStore(path).save([row("ses-keep")]);
    const failures = ["EBUSY", "EPERM", "EAGAIN"].map(failure);
    let attempts = 0;
    const store = new FileSessionStore(path, {}, {
      readFile: (candidate) => {
        attempts += 1;
        const next = failures.shift();
        if (next !== undefined) throw next;
        return readFileSync(candidate, "utf8");
      },
    });

    expect(ids(store.load())).toEqual(["ses-keep"]);
    expect(attempts).toBe(4);
  });

  it("throws instead of reading empty, and writes nothing, when the error persists", () => {
    const dir = tempDir();
    const path = join(dir, "sessions.json");
    new FileSessionStore(path).save([row("ses-keep")]);
    const before = readFileSync(path, "utf8");
    const store = new FileSessionStore(path, {}, {
      readRetryWindowMs: 60,
      readFile: () => {
        throw failure("EBUSY");
      },
    });

    expect(() => store.load()).toThrow(/simulated EBUSY/);
    expect(() => store.save([row("ses-new")])).toThrow(/simulated EBUSY/);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  });

  it("treats only a missing file as empty and fails other errors at once", () => {
    const path = join(tempDir(), "sessions.json");
    expect(new FileSessionStore(path).load()).toEqual([]);
    let attempts = 0;
    const store = new FileSessionStore(path, {}, {
      readFile: () => {
        attempts += 1;
        throw failure("EIO");
      },
    });

    expect(() => store.load()).toThrow(/simulated EIO/);
    expect(attempts).toBe(1);
  });
});

// --- genuine two-process tests ------------------------------------------------

const CHILD_SOURCE = `
import { FileSessionStore } from ${JSON.stringify("")};
const [storePath, prefix, iterations] = process.argv.slice(2);
const store = new FileSessionStore(storePath);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
for (let i = 0; i < Number(iterations); i += 1) {
  store.save([{
    v: 1,
    sessionID: prefix + "-" + i,
    vibeSessionId: "vibe-" + prefix + "-" + i,
    cwd: "/tmp",
    modelId: "test-model",
    thinking: null,
    // Fat rows (~20 KB each; 40 rows stay under the 1 MiB store cap) widen
    // the read/merge/write window so an unlocked save would interleave.
    deliveredFingerprints: Array.from({ length: 300 }, () => "f".repeat(64)),
    deliveredImages: [],
    messages: 0,
  }]);
  pause(2);
}
process.stdout.write("done\\n");
`;

function writeChildScript(dir: string): string {
  const script = join(dir, "writer.mjs");
  const source = CHILD_SOURCE.replace(
    '""',
    JSON.stringify(pathToFileURL(DIST_STORE).href),
  );
  writeFileSync(script, source, "utf8");
  return script;
}

function runChild(script: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`writer exited ${code}: ${stderr}`));
    });
  });
}

async function waitForSavedRows(
  path: string,
  needle: (count: number) => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (needle(new FileSessionStore(path).load().length)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for saved rows in ${path}`);
}

beforeAll(() => {
  // Two-process children import the built store (Node cannot load the TS
  // source on every supported runtime). `npm test` builds via pretest;
  // rebuild here only when the artifact is missing or stale.
  const stale =
    !existsSync(DIST_STORE) || statSync(DIST_STORE).mtimeMs < statSync(SRC_STORE).mtimeMs;
  if (stale) {
    const tscBin = join(PROVIDER_ROOT, "node_modules", "typescript", "bin", "tsc");
    const result = spawnSync(process.execPath, [tscBin, "-p", "tsconfig.json"], {
      cwd: PROVIDER_ROOT,
      encoding: "utf8",
      timeout: 120_000,
    });
    if (result.status !== 0) {
      throw new Error(`building dist/store.js for the two-process tests failed:\n${result.stderr}`);
    }
  }
}, 180_000);

describe("FileSessionStore in real child processes (N3)", () => {
  it("simultaneous writers in two processes preserve both records", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "sessions.json");
    const script = writeChildScript(dir);

    await Promise.all([
      runChild(script, [path, "alpha", "20"]),
      runChild(script, [path, "beta", "20"]),
    ]);

    const loaded = ids(new FileSessionStore(path).load());
    for (let i = 0; i < 20; i += 1) {
      expect(loaded).toContain(`alpha-${i}`);
      expect(loaded).toContain(`beta-${i}`);
    }
    expect(loaded).toHaveLength(40);

    const leftovers = readdirSync(dir).filter(
      (name) => name.endsWith(".tmp") || name.endsWith(".lock"),
    );
    expect(leftovers).toEqual([]);
  }, 60_000);

  it("a writer after a killed lock holder steals the dead lock instead of hanging", async () => {
    const dir = tempDir();
    const path = join(dir, "sessions.json");
    const script = writeChildScript(dir);

    const holder: ChildProcess = spawn(process.execPath, [script, path, "holder", "100000"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let holderStderr = "";
    holder.stderr?.setEncoding("utf8");
    holder.stderr?.on("data", (chunk: string) => {
      holderStderr += chunk;
    });
    const holderExited = new Promise<void>((resolve) => {
      holder.once("exit", () => resolve());
      holder.once("error", () => resolve());
    });
    const stopHolder = async (): Promise<void> => {
      if (holder.exitCode === null && holder.signalCode === null) {
        holder.kill("SIGKILL");
      }
      await holderExited;
    };

    try {
      await waitForSavedRows(path, (count) => count >= 3, 15_000);
    } catch (error) {
      await stopHolder();
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${reason}; holder exitCode=${String(holder.exitCode)}; holder signal=${String(holder.signalCode)}; holder stderr: ${holderStderr || "(none)"}`,
      );
    }
    await stopHolder();

    // The killed holder may have died mid-save, lockfile in place. The next
    // writer must recover promptly and keep what the holder persisted.
    await runChild(script, [path, "next", "5"]);

    const loaded = ids(new FileSessionStore(path).load());
    for (let i = 0; i < 5; i += 1) expect(loaded).toContain(`next-${i}`);
    expect(loaded.filter((id) => id.startsWith("holder-")).length).toBeGreaterThanOrEqual(3);
  }, 60_000);
});
