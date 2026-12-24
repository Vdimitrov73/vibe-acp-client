/**
 * Diagnostics surfacing (Phase 1, R18), adapted from PVLPM/opencode-vibe-agent
 * `src/notify.ts` + `src/log.ts` (MIT License; see NOTICE in this package).
 *
 * Every warning/error the provider raises goes through one `Notifier`: a
 * deduped line to stderr, the same line in a bounded plugin log file in
 * the host's log directory (the host does not record plugin stderr, so a
 * support report starts from the file), and an optional sink (the RPC
 * notice channel registered in index.ts) for surfaces that toast. The
 * notifier never throws: losing a surface must never lose the line, and
 * never break activation.
 */

import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SecretRedactor } from "vibe-acp-client/vibe";

export type NoticeLevel = "info" | "warning" | "error";

const LOG_FILE = "opencode-vibe-provider.log";
const LOG_BACKUP = "opencode-vibe-provider.log.1";
const LOG_ROTATE_BYTES = 1024 * 1024;
const LOG_CEILING_BYTES = 2 * 1024 * 1024;
const SEEN_LIMIT = 256;

export function logDirectory(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const xdg = env["XDG_DATA_HOME"];
  const base =
    xdg !== undefined && xdg.length > 0 ? xdg : join(home, ".local", "share");
  return join(base, "opencode", "log");
}

/**
 * One bounded log file: past 1 MiB it rotates over its single backup;
 * past the 2 MiB ceiling with rotation refused, a line is dropped (one
 * stderr note per instance) rather than growing without bound. A write
 * failure disables the file for the instance after one stderr note.
 */
export class ProviderLog {
  private disabled = false;
  private rotationNoted = false;
  private modeTightened = false;
  private readonly dir: string;

  constructor(
    env: Readonly<Record<string, string | undefined>> = process.env,
    home: string = homedir(),
  ) {
    this.dir = logDirectory(env, home);
  }

  write(line: string): void {
    if (this.disabled) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      const file = join(this.dir, LOG_FILE);
      let size = 0;
      try {
        size = statSync(file).size;
      } catch {
        size = 0;
      }
      if (size > LOG_ROTATE_BYTES) {
        try {
          try {
            unlinkSync(join(this.dir, LOG_BACKUP));
          } catch {
            // No backup to replace yet.
          }
          renameSync(file, join(this.dir, LOG_BACKUP));
          size = 0;
        } catch {
          if (size >= LOG_CEILING_BYTES) {
            if (!this.rotationNoted) {
              this.rotationNoted = true;
              process.stderr.write(
                `[vibe-agent] log rotation blocked at ${size} bytes; lines are dropped until it works\n`,
              );
            }
            return;
          }
        }
      }
      const record = `${new Date().toISOString()} [${process.pid}] [vibe-agent] ${line.replace(/\n/g, "\\n")}\n`;
      appendFileSync(file, record, { encoding: "utf8", mode: 0o600 });
      // `mode` only applies on creation: tighten a log left by an older version.
      if (!this.modeTightened) {
        this.modeTightened = true;
        try {
          chmodSync(file, 0o600);
        } catch {
          // Filesystems without POSIX modes keep logging.
        }
      }
    } catch {
      this.disabled = true;
      try {
        process.stderr.write("[vibe-agent] provider log file disabled after a write failure\n");
      } catch {
        // Nothing else can be done.
      }
    }
  }
}

export interface NoticeSink {
  (level: NoticeLevel, message: string): void;
}

export interface NoticeEntry {
  readonly level: NoticeLevel;
  readonly message: string;
}

const NOTICE_LOG_LIMIT = 50;

/** One sender for every provider warning/error; deduped, bounded, never throws. */
export class Notifier {
  private readonly seen = new Set<string>();
  private readonly entries: NoticeEntry[] = [];
  private sink: NoticeSink | undefined;
  private readonly log: ProviderLog;
  private readonly redactor = new SecretRedactor();

  constructor(log: ProviderLog = new ProviderLog()) {
    this.log = log;
  }

  setSink(sink: NoticeSink | undefined): void {
    this.sink = sink;
  }

  /** Bounded recent notices (what the RPC `pending` method replays). */
  listNotices(): readonly NoticeEntry[] {
    return [...this.entries];
  }

  notice(level: NoticeLevel, raw: string): void {
    try {
      // Redact once, before any surface (stderr, file, RPC) sees the text.
      const message = String(this.redactor.redact(raw));
      const key = `${level}\u0000${message}`;
      if (this.seen.has(key)) return;
      if (this.seen.size >= SEEN_LIMIT) {
        const oldest = this.seen.values().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
      this.seen.add(key);
      this.entries.push({ level, message });
      if (this.entries.length > NOTICE_LOG_LIMIT) this.entries.shift();
      try {
        process.stderr.write(`[vibe-agent] ${message}\n`);
      } catch {
        // stderr is one surface of three; keep going.
      }
      this.log.write(message);
      try {
        this.sink?.(level, message);
      } catch {
        // A surface that went away costs the toast, not the line.
      }
    } catch {
      // The notifier never throws into the plugin.
    }
  }

  warn(message: string): void {
    this.notice("warning", message);
  }

  error(message: string): void {
    this.notice("error", message);
  }
}
