/**
 * Builds the provider descriptor handed to `ctx.provider.transform`: one
 * `vibe-agent` provider whose models are the discovered Vibe aliases, each
 * thinking level a variant, plus the single placeholder model when discovery
 * found no usable runtime.
 */

import { Model, Provider } from "@opencode/plugin";
import type { Discovery, DiscoveredModel } from "./discovery.js";
import { selectDefaultThinking } from "./thinking.js";

export const PROVIDER_ID = "vibe-agent";
export const PROVIDER_NAME = "Vibe Agent";
export const PACKAGE_NAME = "opencode-vibe-provider";
export const PROVIDER_PACKAGE = `aisdk:${PACKAGE_NAME}`;

export interface ProviderCatalog {
  readonly info: Provider.Info;
  readonly models: readonly Model.Info[];
}

export interface CatalogExtras {
  /** Published output-token limits by model id (R8); absent keeps host default. */
  readonly outputLimits?: ReadonlyMap<string, number>;
  /**
   * Default thinking per model (R10 file settings): return a level name to
   * publish it when advertised, null to publish no thinking setting, or
   * undefined for the strongest advertised level.
   */
  readonly thinkingFor?: (
    modelId: string,
    levels: readonly string[],
  ) => string | null | undefined;
}

export function buildCatalog(
  discovery: Discovery,
  extras: CatalogExtras = {},
): ProviderCatalog {
  const info = providerInfo();
  if (discovery.kind === "placeholder") {
    return {
      info,
      models: [
        modelInfo({
          id: discovery.modelId,
          thinking: [],
          name: `${PROVIDER_NAME} unavailable`,
          image: false,
        }),
      ],
    };
  }
  return {
    info,
    models: discovery.models.map((model) =>
      modelInfo({
        id: model.id,
        thinking: model.thinking,
        name: model.id,
        image: discovery.image,
        ...(model.context === undefined ? {} : { context: model.context }),
        ...(model.vision === undefined ? {} : { vision: model.vision }),
        ...(extras.outputLimits?.get(model.id) === undefined
          ? {}
          : { output: extras.outputLimits.get(model.id) }),
        ...(model.confirmedThinking === undefined
          ? {}
          : { confirmedThinking: model.confirmedThinking }),
        ...(extras.thinkingFor === undefined
          ? {}
          : { thinkingDefault: extras.thinkingFor(model.id, model.thinking) }),
      }),
    ),
  };
}

function providerInfo(): Provider.Info {
  try {
    const empty = Provider.Info.empty(Provider.ID.make(PROVIDER_ID));
    return {
      ...empty,
      name: PROVIDER_NAME,
      activation: "auto",
      package: PROVIDER_PACKAGE,
    } as Provider.Info;
  } catch {
    return {
      id: PROVIDER_ID,
      name: PROVIDER_NAME,
      activation: "auto",
      package: PROVIDER_PACKAGE,
    } as unknown as Provider.Info;
  }
}

function modelInfo(input: {
  readonly id: string;
  readonly thinking: readonly string[];
  readonly name: string;
  readonly image: boolean;
  readonly context?: number;
  readonly vision?: boolean;
  readonly output?: number;
  /** Resolved default: level name, null for none, undefined for strongest. */
  readonly thinkingDefault?: string | null;
  /** Discovery-probed default level (F11); beats strongest. */
  readonly confirmedThinking?: string;
}): Model.Info {
  let defaults: Model.Info | null = null;
  try {
    defaults = Model.Info.default(
      Provider.ID.make(PROVIDER_ID),
      Model.ID.make(input.id),
    );
  } catch {
    defaults = null;
  }
  const base = (defaults ?? {}) as Record<string, unknown>;
  const capabilities = (base["capabilities"] ?? {}) as Record<string, unknown>;
  const limit = (base["limit"] ?? {}) as Record<string, unknown>;
  const strongest = selectDefaultThinking(input.thinking, {
    ...(input.thinkingDefault === undefined
      ? {}
      : { configured: input.thinkingDefault }),
    ...(input.confirmedThinking === undefined
      ? {}
      : { confirmed: input.confirmedThinking }),
  });
  return {
    ...base,
    name: input.name,
    capabilities: {
      ...capabilities,
      tools: true,
      // Both must agree, as in delivery: the runtime accepts image blocks and
      // the model is not catalogue-marked text-only.
      input: !input.image || input.vision === false ? ["text"] : ["text", "image"],
      output: ["text"],
    },
    limit: {
      context:
        input.context ??
        (typeof limit["context"] === "number" ? limit["context"] : 200_000),
      output:
        input.output ??
        (typeof limit["output"] === "number" && limit["output"] > 0 ? limit["output"] : 32_000),
    },
    variants: input.thinking.map((level) => ({
      id: level,
      settings: { thinking: level },
    })),
    ...(strongest === null ? {} : { settings: { thinking: strongest } }),
  } as unknown as Model.Info;
}

export type { DiscoveredModel };
