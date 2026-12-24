import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { Notifier, ProviderLog } from "../../src/notify.js";

describe("provider log hygiene", () => {
  it("redacts secret-shaped text on every surface", () => {
    const root = mkdtempSync(join(tmpdir(), "vibe-notify-"));
    try {
      const notifier = new Notifier(new ProviderLog({ XDG_DATA_HOME: root }));
      const seen: string[] = [];
      notifier.setSink((_level, message) => seen.push(message));
      notifier.warn("load failed: Authorization: Bearer abc123DUMMY");

      const file = join(root, "opencode", "log", "opencode-vibe-provider.log");
      const text = readFileSync(file, "utf8") + seen.join() + JSON.stringify(notifier.listNotices());
      expect(text).not.toContain("abc123DUMMY");
      expect(text).toContain("[redacted]");
      if (process.platform !== "win32") {
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
