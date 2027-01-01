/**
 * Trust-gated AGENTS.md deduplication (Phase 0, R5), adapted from
 * PVLPM/opencode-vibe-agent `src/model/instructions.ts` (MIT License; see
 * NOTICE in this package).
 *
 * OpenCode renders instruction files into the system prompt as
 * `Instructions from: <path>` blocks, and Vibe loads the session directory's
 * own AGENTS.md and the VIBE_HOME AGENTS.md itself. Forwarding both copies
 * wastes context. A block is stripped only when Vibe provably loads that
 * exact file:
 * - the project file only when the session's latest session/new or
 *   session/load answer reported workspace trust "trusted" (an untrusted
 *   directory means Vibe read no project file, so stripping would delete the
 *   project's instructions instead of de-duplicating them);
 * - the VIBE_HOME file on content match alone (Vibe always loads it).
 * The extent check is exact: the header is followed by exactly what the
 * file holds now (BOM and CRLF/LF treated as equal, since the read path
 * between may normalise them). Anything else travels unchanged - a parent
 * directory's or subdirectory's AGENTS.md, CLAUDE.md, OpenCode's own config
 * AGENTS.md, and any block this build does not recognise.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { vibeHomeDir, type WorkspaceTrust } from "vibe-acp-client/vibe";

const HEADER_PREFIX = "Instructions from: ";
const MAX_INSTRUCTION_BYTES = 1024 * 1024;

export interface InstructionSources {
  readonly cwd: string;
  readonly vibeHome: string;
  readonly opencodeConfig: string;
  readonly projectTrusted: boolean;
}

export function resolveInstructionSources(
  cwd: string,
  trust: WorkspaceTrust | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): InstructionSources {
  return {
    cwd: resolve(cwd),
    vibeHome: vibeHomeDir(env, home),
    opencodeConfig: opencodeConfigOf(env, home),
    projectTrusted: trust === "trusted",
  };
}

/** OpenCode's global config directory (XDG on every platform). */
export function opencodeConfigOf(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const explicit = env["OPENCODE_CONFIG_DIR"];
  if (explicit !== undefined && explicit.length > 0) return resolve(explicit);
  const xdg = env["XDG_CONFIG_HOME"];
  const base =
    xdg !== undefined && xdg.length > 0 ? resolve(xdg) : join(home, ".config");
  return join(base, "opencode");
}

/** Absolute paths compared as the filesystem sees them on this platform. */
function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isUnder(path: string, dir: string): boolean {
  const resolved = resolve(path);
  const base = resolve(dir);
  const prefix = base.endsWith(sep) ? base : base + sep;
  if (process.platform === "win32") {
    return resolved.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return resolved.startsWith(prefix);
}

/** The file Vibe certainly loads itself, or null when `path` is not one. */
function loadedFile(path: string, sources: InstructionSources): string | null {
  if (!isAbsolute(path)) return null;
  if (basename(path).toLowerCase() !== "agents.md") return null;
  if (samePath(path, sources.opencodeConfig) || isUnder(path, sources.opencodeConfig)) {
    return null;
  }
  if (sources.projectTrusted && samePath(path, join(sources.cwd, "AGENTS.md"))) {
    return path;
  }
  if (samePath(path, join(sources.vibeHome, "AGENTS.md"))) return path;
  return null;
}

/** Current file content in the spellings the read path may have produced. */
function contentVariants(raw: string): string[] {
  const lf = raw.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
  const variants = new Set<string>([raw, lf, lf.replace(/\n/g, "\r\n")]);
  // The block joiner may have absorbed the file's single trailing newline.
  for (const variant of [...variants]) {
    if (variant.endsWith("\n")) variants.add(variant.slice(0, -1));
    if (variant.endsWith("\r\n")) variants.add(variant.slice(0, -2));
  }
  return [...variants].sort((a, b) => b.length - a.length);
}

function readInstructionFile(path: string): string | null {
  try {
    const text = readFileSync(path, "utf8");
    return text.length <= MAX_INSTRUCTION_BYTES ? text : null;
  } catch {
    return null;
  }
}

/**
 * Removes `Instructions from:` blocks for files Vibe loads itself (see the
 * header contract). Every other byte travels unchanged.
 */
export function stripLoadedInstructions(
  text: string,
  sources: InstructionSources,
): string {
  let out = text;
  let searchFrom = 0;
  for (;;) {
    const headerAt = findHeader(out, searchFrom);
    if (headerAt < 0) return out;
    const lineEnd = out.indexOf("\n", headerAt);
    const headerLine = (lineEnd < 0 ? out.slice(headerAt) : out.slice(headerAt, lineEnd))
      .replace(/\r$/, "");
    const path = headerLine.slice(HEADER_PREFIX.length).trim();
    const file = loadedFile(path, sources);
    const content = file === null ? null : readInstructionFile(file);
    if (content === null) {
      searchFrom = headerAt + HEADER_PREFIX.length;
      continue;
    }
    const bodyStart = lineEnd < 0 ? out.length : lineEnd + 1;
    const matched = contentVariants(content).find((variant) =>
      out.startsWith(variant, bodyStart),
    );
    if (matched === undefined) {
      searchFrom = headerAt + HEADER_PREFIX.length;
      continue;
    }
    let end = bodyStart + matched.length;
    // Absorb one blank-line joiner after the block, or before it at the
    // start, so no doubled separator is left behind.
    if (out.startsWith("\n\n", end)) {
      end += 2;
    } else if (out.startsWith("\n", end) && headerAt === 0) {
      end += 1;
    }
    const prefix = out.slice(0, headerAt);
    const suffix = out.slice(end);
    out = prefix.endsWith("\n\n") && suffix.length > 0 ? prefix.slice(0, -1) + suffix : prefix + suffix;
    searchFrom = headerAt;
  }
}

function findHeader(text: string, from: number): number {
  let at = text.indexOf(HEADER_PREFIX, from);
  while (at >= 0) {
    if (at === 0 || text[at - 1] === "\n") return at;
    at = text.indexOf(HEADER_PREFIX, at + HEADER_PREFIX.length);
  }
  return -1;
}
