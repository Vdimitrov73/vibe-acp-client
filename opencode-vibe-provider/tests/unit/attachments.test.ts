import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AttachmentStore,
  canonicalBase64,
  decodeImageData,
  hashBytes,
  MAX_IMAGE_BYTES,
} from "../../src/attachments.js";
import { FileSessionStore, type SessionRow } from "../../src/store.js";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vibe-attach-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

describe("AttachmentStore", () => {
  it("stores by content hash and verifies on read", () => {
    const store = new AttachmentStore(dir);
    const ref = store.put(PNG, "image/png");
    expect(ref).toEqual({ sha256: hashBytes(PNG), mediaType: "image/png", bytes: PNG.length });
    expect(store.get(ref)).toEqual(PNG);
    // Deduped: a second put of the same bytes is the same reference.
    expect(store.put(PNG, "image/png")).toEqual(ref);
  });

  it("returns null for missing or corrupted payloads", () => {
    const store = new AttachmentStore(dir);
    const ref = store.put(PNG, "image/png");
    expect(store.get({ ...ref, sha256: "0".repeat(64) })).toBeNull();
    writeFileSync(join(dir, ref.sha256), Buffer.from([9, 9, 9, 9, 9, 9, 9]));
    expect(store.get(ref)).toBeNull();
    writeFileSync(join(dir, ref.sha256), Buffer.from(PNG.subarray(0, 3)));
    expect(store.get(ref)).toBeNull();
  });

  it("repairs a same-length corrupted payload on put", () => {
    const store = new AttachmentStore(dir);
    const ref = store.put(PNG, "image/png");
    writeFileSync(join(dir, ref.sha256), Buffer.alloc(PNG.length, 0xff));
    expect(store.get(ref)).toBeNull();

    expect(store.put(PNG, "image/png")).toEqual(ref);
    expect(store.get(ref)).toEqual(PNG);
  });

  it("sweeps temp files a dead process left, but not a fresh one (C5)", () => {
    const store = new AttachmentStore(dir);
    const keep = store.put(PNG, "image/png");
    const leftover = `${keep.sha256}.123.${randomUUID()}.tmp`;
    const active = `${keep.sha256}.456.${randomUUID()}.tmp`;
    for (const name of [leftover, active, "notes.tmp"]) writeFileSync(join(dir, name), "x");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const name of [leftover, "notes.tmp"]) utimesSync(join(dir, name), old, old);
    store.sweep(new Set([keep.sha256]));
    expect(readdirSync(dir).sort()).toEqual([keep.sha256, active, "notes.tmp"].sort());
  });

  it("sweeps unreferenced payloads only", () => {
    const store = new AttachmentStore(dir);
    const keep = store.put(PNG, "image/png");
    const drop = store.put(Buffer.from("other"), "image/gif");
    store.sweep(new Set([keep.sha256]));
    expect(store.get(keep)).not.toBeNull();
    expect(store.get(drop)).toBeNull();
  });
});

describe("decodeImageData", () => {
  it("accepts canonical base64 and bytes within limits, rejects the rest", () => {
    expect(decodeImageData(PNG.toString("base64"))).toEqual(PNG);
    expect(decodeImageData(new Uint8Array(PNG))).toEqual(PNG);
    expect(decodeImageData("not base64!!")).toBeNull();
    expect(decodeImageData("aGVsbG8")).toBeNull(); // unpadded length
    expect(canonicalBase64(PNG.toString("base64"))).toBe(true);
    const big = Buffer.alloc(MAX_IMAGE_BYTES + 1, 1);
    expect(decodeImageData(big.toString("base64"))).toBeNull();
    expect(decodeImageData(42)).toBeNull();
  });
});

describe("FileSessionStore merge (F3)", () => {
  const rowFor = (sessionID: string): SessionRow => ({
    v: 1,
    sessionID,
    vibeSessionId: `vibe-${sessionID}`,
    cwd: "/tmp/proj",
    modelId: "fake-model-a",
    thinking: null,
    deliveredFingerprints: [],
    deliveredImages: [],
    messages: 0,
  });

  it("preserves another writer's rows and honours tombstones", () => {
    const path = join(dir, "merge.json");
    const a = new FileSessionStore(path);
    const b = new FileSessionStore(path);
    a.save([rowFor("ses-a")]);
    b.save([rowFor("ses-b")]);
    expect(new FileSessionStore(path).load().map((r) => r.sessionID).sort()).toEqual([
      "ses-a",
      "ses-b",
    ]);
    // Deleting ses-a from A must not resurrect it via B's later save.
    a.save([], ["ses-a"]);
    b.save([rowFor("ses-b")]);
    expect(new FileSessionStore(path).load().map((r) => r.sessionID)).toEqual(["ses-b"]);
  });
});

describe("FileSessionStore", () => {
  const row: SessionRow = {
    v: 1,
    sessionID: "ses-1",
    vibeSessionId: "vibe-1",
    cwd: "/tmp/proj",
    modelId: "fake-model-a",
    thinking: null,
    deliveredFingerprints: ["abc"],
    deliveredImages: [[{ sha256: "d".repeat(64), mediaType: "image/png", bytes: 3 }]],
    messages: 1,
  };

  it("round-trips rows atomically", () => {
    const path = join(dir, "sessions.json");
    const store = new FileSessionStore(path);
    expect(store.load()).toEqual([]);
    store.save([row]);
    expect(new FileSessionStore(path).load()).toEqual([row]);
  });

  it("reads malformed or oversized files as empty", () => {
    const path = join(dir, "sessions.json");
    writeFileSync(path, "{broken");
    expect(new FileSessionStore(path).load()).toEqual([]);
    writeFileSync(path, JSON.stringify([{ nope: true }]));
    expect(new FileSessionStore(path).load()).toEqual([]);
    expect(readFileSync(path, "utf8")).toContain("nope");
  });
});
