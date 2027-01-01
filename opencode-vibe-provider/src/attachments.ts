/**
 * Content-addressed image attachment store (Phase 2, R11+R13).
 *
 * Decoded image payloads are stored once by their SHA-256 under the
 * OpenCode config directory; session records persist only references
 * (`ImageRef`), never Base64. A reference is therefore only as good as
 * its bytes: `get` re-hashes and size-checks on every read, and a
 * missing/corrupt payload returns null so recovery can refuse instead of
 * silently replaying a prompt without its original attachments.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES_PER_PROMPT = 8;
export const MAX_ATTACHMENT_STORE_BYTES = 256 * 1024 * 1024;
/** A temp file this old was left by a process that died during `put`. */
const LEFTOVER_TMP_MS = 60 * 60 * 1000;
const PAYLOAD_NAME = /^[0-9a-f]{64}$/;
const TMP_NAME = /^[0-9a-f]{64}\.\d+\.[0-9a-f-]{36}\.tmp$/;
/** Media types the ACP runtime accepts as image blocks. */
export const ACP_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export interface ImageRef {
  readonly sha256: string;
  readonly mediaType: string;
  readonly bytes: number;
}

export function hashBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const BASE64_SHAPE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Canonical Base64 only: a lenient decode would hash different bytes than sent. */
export function canonicalBase64(data: string): boolean {
  if (data.length % 4 !== 0) return false;
  if (!BASE64_SHAPE.test(data)) return false;
  try {
    return Buffer.from(data, "base64").toString("base64") === data;
  } catch {
    return false;
  }
}

/** Decoded bytes of an AI SDK file part payload, or null when unusable/oversized. */
export function decodeImageData(data: unknown): Buffer | null {
  if (typeof data === "string") {
    if (!canonicalBase64(data)) return null;
    const bytes = Buffer.from(data, "base64");
    return bytes.length <= MAX_IMAGE_BYTES ? bytes : null;
  }
  if (data instanceof Uint8Array) {
    if (data.byteLength > MAX_IMAGE_BYTES) return null;
    return Buffer.from(data);
  }
  return null;
}

export class AttachmentStore {
  constructor(private readonly dir: string) {}

  refFor(bytes: Buffer, mediaType: string): ImageRef {
    return { sha256: hashBytes(bytes), mediaType, bytes: bytes.length };
  }

  /** Stores bytes under their content hash (0600); returns the reference. */
  put(bytes: Buffer, mediaType: string): ImageRef {
    const ref = this.refFor(bytes, mediaType);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = join(this.dir, ref.sha256);
    let valid = false;
    try {
      const existing = statSync(path);
      if (existing.isFile() && existing.size === bytes.length) {
        valid = hashBytes(readFileSync(path)) === ref.sha256;
      }
    } catch {
      valid = false;
    }
    if (!valid) {
      const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, bytes, { mode: 0o600 });
        renameSync(tmp, path);
      } catch (error) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // Best-effort temp cleanup; the put has already failed.
        }
        throw error;
      }
    }
    return ref;
  }

  /** Verified bytes for a reference, or null when missing/corrupt. */
  get(ref: ImageRef): Buffer | null {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(this.dir, ref.sha256));
    } catch {
      return null;
    }
    if (bytes.length !== ref.bytes) return null;
    if (hashBytes(bytes) !== ref.sha256) return null;
    return bytes;
  }

  totalBytes(): number {
    let total = 0;
    for (const name of this.list(PAYLOAD_NAME)) {
      try {
        total += statSync(join(this.dir, name)).size;
      } catch {
        // Vanished mid-scan: not ours to account.
      }
    }
    return total;
  }

  /**
   * Deletes every stored payload whose hash is not referenced, and temp files
   * old enough that no live `put` still writes them; best effort.
   */
  sweep(keep: ReadonlySet<string>): void {
    for (const name of this.list(TMP_NAME)) {
      const path = join(this.dir, name);
      try {
        if (Date.now() - statSync(path).mtimeMs > LEFTOVER_TMP_MS) rmSync(path, { force: true });
      } catch {
        // Gone already, or locked (Windows): the next sweep tries again.
      }
    }
    for (const name of this.list(PAYLOAD_NAME)) {
      if (keep.has(name)) continue;
      try {
        rmSync(join(this.dir, name), { force: true });
      } catch {
        // A locked file (Windows) is retried on the next sweep.
      }
    }
  }

  private list(shape: RegExp): string[] {
    try {
      return readdirSync(this.dir).filter((name) => shape.test(name));
    } catch {
      return [];
    }
  }
}

/** Session-store directory beside the session rows file (config dir). */
export function attachmentDirOf(configDir: string): string {
  return join(configDir, "vibe-agent-attachments");
}
