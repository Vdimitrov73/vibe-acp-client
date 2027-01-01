import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeCatalogCache, type CatalogCacheRow } from "../../src/catalog-cache.js";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vibe-catalog-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("writeCatalogCache", () => {
  it.skipIf(process.platform === "win32")("writes the cache for its owner only (A4)", () => {
    const path = join(dir, "vibe-agent-catalog.json");
    // A file from an older version is tightened by the next write.
    writeFileSync(path, "{}");
    chmodSync(path, 0o664);
    writeCatalogCache(path, {} as CatalogCacheRow);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});
