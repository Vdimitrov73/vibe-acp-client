/**
 * Model metadata from Vibe's own files: context limits, vision support and
 * the name<->alias mapping ACP does not publish.
 *
 * Two sources, both model metadata only (never credentials):
 * - `<vibe home>/model_catalog_cache.json` -- the catalogue the runtime
 *   fetches for itself: `{ "<hash>": { payload: { models: [...] } } }` with
 *   per-model `id`, `aliases`, `max_context_length`, `capabilities.vision`.
 * - `<vibe home>/config.toml` `[[models]]` entries -- the operator's own
 *   model definitions. Only `name`, `alias`, `max_context_length` and
 *   `supports_images` are read; every other key and section is ignored and
 *   nothing from the file is ever logged.
 * - `<vibe home>/managed_config_cache.json` payloads -- the managed (admin)
 *   configuration Vibe caches, whose payload strings are TOML with the same
 *   `[[models]]` shape. Newer payloads (by `stored_at_timestamp`) win over
 *   older ones, and the local `config.toml` wins over both.
 *
 * Vibe advertises most models under both their canonical name and their
 * alias; grouping advertised choices by the metadata canonical id collapses
 * each pair to one published model (preferring the alias when one exists).
 * An exact canonical id always wins over another model's alias claim, and an
 * alias claimed by several models is not mapped at all.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const MAX_CATALOGUE_BYTES = 2 * 1024 * 1024;
const MAX_CONFIG_BYTES = 1 * 1024 * 1024;

export interface ModelMetadata {
  readonly canonicalId: string;
  readonly preferredId: string;
  readonly aliases: readonly string[];
  readonly context?: number;
  readonly vision?: boolean;
}

export interface CatalogueModel {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly context?: number;
  readonly vision?: boolean;
}

export interface AdminModel {
  readonly name: string;
  readonly alias?: string;
  readonly context?: number;
  readonly vision?: boolean;
}

export interface ModelMetadataIndex {
  /** Every advertised id (canonical or unique alias) -> its metadata. */
  readonly byAnyId: ReadonlyMap<string, ModelMetadata>;
}

/** Reads all metadata sources from a Vibe home; never throws. */
export function readModelMetadata(vibeHome: string): ModelMetadataIndex {
  return buildMetadataIndex(
    parseCatalogueModels(readSmallFile(join(vibeHome, "model_catalog_cache.json"), MAX_CATALOGUE_BYTES)),
    [
      ...parseManagedModels(readSmallFile(join(vibeHome, "managed_config_cache.json"), MAX_CATALOGUE_BYTES)),
      ...parseAdminModels(readSmallFile(join(vibeHome, "config.toml"), MAX_CONFIG_BYTES)),
    ],
  );
}

/**
 * Parses managed-config cache payloads (TOML strings) oldest-first so the
 * newest payload's values win in buildMetadataIndex's merge.
 */
export function parseManagedModels(text: string): AdminModel[] {
  if (text.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const sections: Array<{ storedAt: number; payload: string }> = [];
  for (const section of Object.values(parsed as Record<string, unknown>)) {
    if (typeof section !== "object" || section === null) continue;
    const record = section as Record<string, unknown>;
    const payload = record["payload"];
    if (typeof payload !== "string") continue;
    const storedAt = record["stored_at_timestamp"];
    sections.push({
      storedAt: typeof storedAt === "number" && Number.isFinite(storedAt) ? storedAt : 0,
      payload,
    });
  }
  sections.sort((a, b) => a.storedAt - b.storedAt);
  return sections.flatMap((section) => parseAdminModels(section.payload));
}

function readSmallFile(path: string, maxBytes: number): string {
  try {
    const text = readFileSync(path, "utf8");
    return text.length <= maxBytes ? text : "";
  } catch {
    return "";
  }
}

export function buildMetadataIndex(
  catalogue: readonly CatalogueModel[],
  admin: readonly AdminModel[],
): ModelMetadataIndex {
  const byCanonical = new Map<string, ModelMetadata>();
  for (const entry of catalogue) {
    byCanonical.set(entry.id, {
      canonicalId: entry.id,
      preferredId: entry.id,
      aliases: [...entry.aliases],
      ...(entry.context === undefined ? {} : { context: entry.context }),
      ...(entry.vision === undefined ? {} : { vision: entry.vision }),
    });
  }
  for (const entry of admin) {
    const existing = byCanonical.get(entry.name);
    const aliases = new Set<string>(existing?.aliases ?? []);
    if (entry.alias !== undefined && entry.alias.length > 0) aliases.add(entry.alias);
    const context = entry.context ?? existing?.context;
    const vision = entry.vision ?? existing?.vision;
    byCanonical.set(entry.name, {
      canonicalId: entry.name,
      preferredId: entry.alias ?? existing?.preferredId ?? entry.name,
      aliases: [...aliases],
      ...(context === undefined ? {} : { context }),
      ...(vision === undefined ? {} : { vision }),
    });
  }

  const aliasClaims = new Map<string, number>();
  for (const meta of byCanonical.values()) {
    for (const alias of meta.aliases) {
      aliasClaims.set(alias, (aliasClaims.get(alias) ?? 0) + 1);
    }
  }
  const byAnyId = new Map<string, ModelMetadata>();
  for (const meta of byCanonical.values()) {
    for (const alias of meta.aliases) {
      if (alias !== meta.canonicalId && aliasClaims.get(alias) === 1) {
        byAnyId.set(alias, meta);
      }
    }
  }
  // Canonical ids last: an exact id always beats another model's alias claim.
  for (const meta of byCanonical.values()) {
    byAnyId.set(meta.canonicalId, meta);
  }
  return { byAnyId };
}

export function parseCatalogueModels(text: string): CatalogueModel[] {
  if (text.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  for (const section of Object.values(parsed as Record<string, unknown>)) {
    if (typeof section !== "object" || section === null) continue;
    let payload: unknown = (section as Record<string, unknown>)["payload"];
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload) as unknown;
      } catch {
        continue;
      }
    }
    if (typeof payload !== "object" || payload === null) continue;
    const models = (payload as Record<string, unknown>)["models"];
    if (!Array.isArray(models)) continue;
    const out: CatalogueModel[] = [];
    for (const entry of models) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as Record<string, unknown>;
      const id = record["id"];
      if (typeof id !== "string" || id.length === 0) continue;
      const aliases = Array.isArray(record["aliases"])
        ? record["aliases"].filter(
            (alias): alias is string => typeof alias === "string" && alias.length > 0,
          )
        : [];
      const context = positiveInt(record["max_context_length"]);
      const capabilities = record["capabilities"] as Record<string, unknown> | null;
      const vision =
        typeof capabilities === "object" && capabilities !== null && typeof capabilities["vision"] === "boolean"
          ? capabilities["vision"]
          : undefined;
      out.push({
        id,
        aliases,
        ...(context === undefined ? {} : { context }),
        ...(vision === undefined ? {} : { vision }),
      });
    }
    if (out.length > 0) return out;
  }
  return [];
}

export function parseAdminModels(text: string): AdminModel[] {
  const models: AdminModel[] = [];
  let inModels = false;
  let current: {
    name?: string;
    alias?: string;
    context?: number;
    vision?: boolean;
  } | null = null;
  const flush = (): void => {
    if (current?.name !== undefined && current.name.length > 0) {
      models.push({
        name: current.name,
        ...(current.alias === undefined ? {} : { alias: current.alias }),
        ...(current.context === undefined ? {} : { context: current.context }),
        ...(current.vision === undefined ? {} : { vision: current.vision }),
      });
    }
    current = null;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[[")) {
      flush();
      inModels = line === "[[models]]";
      if (inModels) current = {};
      continue;
    }
    if (line.startsWith("[")) {
      flush();
      inModels = false;
      continue;
    }
    if (!inModels || current === null) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "name" || key === "alias") {
      const parsed = parseTomlString(value);
      if (parsed !== null) current[key] = parsed;
    } else if (key === "max_context_length") {
      const parsed = positiveInt(Number(value.split(/[\s#]/)[0]));
      if (parsed !== undefined) current.context = parsed;
    } else if (key === "supports_images") {
      if (value.startsWith("true")) current.vision = true;
      else if (value.startsWith("false")) current.vision = false;
    }
    // Every other key is deliberately not read.
  }
  flush();
  return models;
}

function parseTomlString(value: string): string | null {
  if (value.startsWith('"')) {
    const end = value.indexOf('"', 1);
    return end > 1 ? value.slice(1, end) : null;
  }
  if (value.startsWith("'")) {
    const end = value.indexOf("'", 1);
    return end > 1 ? value.slice(1, end) : null;
  }
  return null;
}

/**
 * Output-token limits from the host's `mistral` provider records
 * (models.dev), matched by exact id first, then through a model's
 * advertised aliases when every claim agrees. Unknown stays unknown:
 * callers keep the host default rather than guessing. (Phase 1, R8.)
 */
export function outputLimitsFor(
  models: readonly { readonly id: string; readonly aliases?: readonly string[] }[],
  mistralModels: ReadonlyMap<string, unknown> | undefined,
): Map<string, number> {
  const out = new Map<string, number>();
  if (mistralModels === undefined) return out;
  const outputOf = (value: unknown): number | undefined => {
    if (typeof value !== "object" || value === null) return undefined;
    const limit = (value as Record<string, unknown>)["limit"];
    if (typeof limit !== "object" || limit === null) return undefined;
    return positiveInt((limit as Record<string, unknown>)["output"]);
  };
  for (const model of models) {
    const exact = outputOf(mistralModels.get(model.id));
    if (exact !== undefined) {
      out.set(model.id, exact);
      continue;
    }
    const claimed = new Set<number>();
    for (const alias of model.aliases ?? []) {
      const viaAlias = outputOf(mistralModels.get(alias));
      if (viaAlias !== undefined) claimed.add(viaAlias);
    }
    if (claimed.size === 1) out.set(model.id, [...claimed][0] as number);
  }
  return out;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}
