/**
 * OpenCode prompt -> one Vibe task text.
 *
 * A provider call carries the whole OpenCode conversation; Vibe runs its own
 * session per call, so the conversation is rendered as a bounded transcript
 * whose last user message is the current request. Reasoning parts are not
 * forwarded (thought text stays out of prompts this package builds), file
 * parts degrade to an attachment label (the facade sends text prompts only),
 * and tool calls/results render as ordinary transcript lines.
 */

import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Prompt,
} from "@ai-sdk/provider";
import { createHash } from "node:crypto";
import type { ConfigOption, SessionUpdateEvent } from "vibe-acp-client/vibe";
import {
  ACP_IMAGE_TYPES,
  decodeImageData,
  hashBytes,
  type ImageRef,
} from "./attachments.js";
import {
  resolveInstructionSources,
  stripLoadedInstructions,
  type InstructionSources,
} from "./instructions.js";

const MAX_PART_CHARS = 16_000;
/** Default flattened-task cap when the model's context is unknown. */
export const MAX_TASK_CHARS = 240_000;
/** Hard ceiling for a context-scaled task cap, whatever the model advertises. */
export const MAX_TASK_CHARS_HARD_CAP = 3_500_000;
/** Rough characters-per-token estimate used to scale the cap (code-dense prompts run lower). */
const CHARS_PER_TOKEN = 3;

/** Task-text cap for a model with a known context window, in tokens. */
export function taskCharsForContext(contextTokens: number | undefined): number | undefined {
  if (contextTokens === undefined || !Number.isFinite(contextTokens) || contextTokens <= 0) {
    return undefined;
  }
  return Math.min(Math.floor(contextTokens * CHARS_PER_TOKEN), MAX_TASK_CHARS_HARD_CAP);
}

/**
 * Fallback instruction seeded with every provider task (F13): an ACP
 * elicitation cancel/decline carries no content channel back to the
 * model, so without this the model can misreport a cancelled question
 * as still pending. The guidance makes the chat restatement explicit.
 */
export const ELICITATION_FALLBACK_GUIDANCE =
  "If a question you asked with ui.ask_user_question comes back cancelled " +
  "or declined with no answers, do not say you are waiting for an answer: " +
  "the question was not answered, so restate it (with its options) as " +
  "ordinary chat text in your reply and continue from the user's next message.";

const HEADER =
  "You are Mistral Vibe running inside OpenCode: the user reads your replies " +
  "here and answers your approval asks here, and titles, compaction and slash " +
  "commands are OpenCode's, not your terminal's. Continue the conversation " +
  "below; the last user message is the current request. Filesystem, shell and " +
  "other tools you use run through your own Vibe tool loop under OpenCode's " +
  "approval prompts. " +
  ELICITATION_FALLBACK_GUIDANCE +
  "\n\n";

/** One user message as delivered: rendered text plus its accepted images. */
export interface ExtractedUserMessage {
  readonly text: string;
  readonly images: readonly ExtractedImage[];
}

export interface ExtractedImage {
  readonly mediaType: string;
  readonly bytes: Buffer;
  readonly ref: ImageRef;
}

/**
 * Canonical prompt fingerprint (Phase 2, R11+R13): SHA-256 over the
 * rendered text and the ordered identities of its accepted images
 * (content hash, MIME type, decoded size, position). The same text with
 * a replaced image fingerprints differently, so an attachment swap is a
 * lineage divergence, never a silent no-op.
 */
export function fingerprintOf(
  text: string,
  images: readonly ExtractedImage[] | readonly ImageRef[],
): string {
  const identity = images.map((image) => {
    const ref = "ref" in image ? image.ref : image;
    return [ref.sha256, ref.mediaType, ref.bytes];
  });
  return createHash("sha256")
    .update(JSON.stringify({ t: text, i: identity }))
    .digest("hex");
}

/**
 * User messages of a prompt with their accepted images (ACP types,
 * canonical Base64/bytes, <=10 MiB). Unsupported or undecodable
 * attachments stay out of the image list; their text render keeps the
 * `[attachment: ...]` label, marked not-sent for unsupported image types.
 */
export function extractUserMessages(
  prompt: LanguageModelV3Prompt,
): ExtractedUserMessage[] {
  const out: ExtractedUserMessage[] = [];
  for (const message of prompt) {
    if (message.role !== "user") continue;
    const lines: string[] = [];
    const images: ExtractedImage[] = [];
    for (const part of message.content) {
      const record =
        typeof part === "object" && part !== null
          ? (part as unknown as Record<string, unknown>)
          : undefined;
      if (record?.["type"] === "text" && typeof record["text"] === "string") {
        const trimmed = record["text"].trim();
        if (trimmed.length > 0) lines.push(trimmed);
      } else if (record?.["type"] === "file") {
        const mediaType =
          typeof record["mediaType"] === "string" ? record["mediaType"] : "unknown";
        lines.push(`[attachment: ${mediaType}]`);
        if (ACP_IMAGE_TYPES.has(mediaType)) {
          const bytes = decodeImageData(record["data"]);
          if (bytes !== null) {
            images.push({
              mediaType,
              bytes,
              ref: { sha256: hashBytes(bytes), mediaType, bytes: bytes.length },
            });
          }
        }
      }
    }
    const text = lines.join("\n");
    if (text.length > 0) out.push({ text, images });
  }
  return out;
}

/**
 * Config id of the reasoning-effort selector: the option ACP categorises as
 * `thought_level`, whatever id it holds, falling back to the historical
 * `thinking` id when the snapshot carries no such option.
 */
export function thinkingOptionId(
  configOptions: readonly ConfigOption[] | null | undefined,
): string {
  const byCategory = configOptions?.find((option) => option.category === "thought_level");
  return byCategory?.id ?? "thinking";
}

/**
 * Id of a non-default `agent` selection that must be reset before model
 * pinning, or null when no reset is needed. A session opened under a
 * named Vibe agent whose definition pins `active_model` (for example a
 * project `.vibe/config.toml` with `default_agent`) never reflects model
 * writes in its config snapshot - the pinned model wins every response,
 * so model confirmation fails permanently. Resetting the agent to
 * `default` (a confirmed write) unpins the session; the provider's
 * contract is OpenCode-selected models, so the pin is dropped rather
 * than honoured.
 */
export function agentResetOptionId(
  configOptions: readonly ConfigOption[] | null | undefined,
): string | null {
  const option = configOptions?.find(
    (candidate) =>
      candidate.type === "select" &&
      (candidate.id === "agent" || candidate.category === "agent"),
  );
  if (option === undefined || option.value === "default") return null;
  return option.options?.some((choice) => choice.value === "default") ? option.id : null;
}

/**
 * Renders a provider prompt as the single task text sent to Vibe, capped at
 * `maxTaskChars` (default MAX_TASK_CHARS; callers scale it to the model's
 * published context so formal compaction, not silent truncation, is what
 * bounds long conversations).
 */
export function promptToTask(
  prompt: LanguageModelV3Prompt,
  maxTaskChars: number = MAX_TASK_CHARS,
  sources?: InstructionSources,
  cwd?: string,
): string {
  const resolved =
    sources ??
    (cwd === undefined ? undefined : resolveInstructionSources(cwd, undefined));
  const system: string[] = [];
  const lines: string[] = [];
  for (const message of prompt) {
    if (message.role === "system") {
      if (message.content.length > 0) system.push(message.content);
      continue;
    }
    for (const part of message.content) {
      const rendered = renderPart(message.role, part);
      if (rendered !== null) lines.push(rendered);
    }
  }
  const sections: string[] = [HEADER];
  if (system.length > 0) {
    const joined = system.join("\n\n");
    // The Vibe home AGENTS.md is stripped on content match alone; the project
    // file needs proven trust, which the caller passes via `sources`.
    const stripped = resolved === undefined ? joined : stripLoadedInstructions(joined, resolved);
    if (stripped.trim().length > 0) {
      sections.push(`System instructions:\n${truncate(stripped, MAX_PART_CHARS)}\n\n`);
    }
  }
  sections.push(lines.join("\n"));
  return capTotal(sections.join(""), maxTaskChars);
}

function renderPart(role: string, part: unknown): string | null {
  if (typeof part !== "object" || part === null) return null;
  const record = part as Record<string, unknown>;
  switch (record["type"]) {
    case "text": {
      const text = typeof record["text"] === "string" ? record["text"] : "";
      if (text.length === 0) return null;
      return `${roleLabel(role)}: ${truncate(text, MAX_PART_CHARS)}`;
    }
    case "file": {
      const mediaType =
        typeof record["mediaType"] === "string" ? record["mediaType"] : "unknown";
      const unsupported =
        mediaType.startsWith("image/") && !ACP_IMAGE_TYPES.has(mediaType);
      return `${roleLabel(role)}: [attachment: ${mediaType}${unsupported ? ", not sent: unsupported type" : ""}]`;
    }
    case "reasoning":
      // Deliberately not forwarded: prior reasoning text is not prompt data.
      return null;
    case "tool-call": {
      const name = typeof record["toolName"] === "string" ? record["toolName"] : "?";
      return `${roleLabel(role)}: [tool call ${name}: ${boundedJson(record["input"])}]`;
    }
    case "tool-result": {
      const name = typeof record["toolName"] === "string" ? record["toolName"] : "?";
      return `[tool result ${name}: ${boundedJson(record["output"])}]`;
    }
    case "tool-approval-response":
      return `${roleLabel(role)}: [tool approval response]`;
    default:
      return null;
  }
}

function roleLabel(role: string): string {
  return role === "user" ? "User" : role === "assistant" ? "Assistant" : "Tool";
}

function boundedJson(value: unknown): string {
  try {
    return truncate(JSON.stringify(value) ?? "null", MAX_PART_CHARS);
  } catch {
    return "[unserializable]";
  }
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tail = Math.floor(maxChars / 3);
  const head = maxChars - tail;
  return `${text.slice(0, head)}\n[...truncated...]\n${text.slice(text.length - tail)}`;
}

function capTotal(text: string, maxTaskChars: number): string {
  if (text.length <= maxTaskChars) return text;
  const tail = Math.floor(maxTaskChars / 3);
  const head = maxTaskChars - tail;
  return `${text.slice(0, head)}\n[...transcript truncated...]\n${text.slice(text.length - tail)}`;
}

/**
 * Renders a slice of a provider prompt as transcript lines (foreign
 * catch-up, R16): the same per-part rendering as a seed, without the
 * header/system framing.
 */
export function renderPromptSlice(
  prompt: LanguageModelV3Prompt,
  sources?: InstructionSources,
): string {
  const lines: string[] = [];
  for (const message of prompt) {
    if (message.role === "system") continue;
    for (const part of message.content) {
      const rendered = renderPart(message.role, part);
      if (rendered !== null) lines.push(rendered);
    }
  }
  void sources;
  return lines.join("\n");
}

/** Text of an agent_message_chunk update; every other update yields null. */
export function agentTextDelta(event: SessionUpdateEvent): string | null {
  const update = event.update as unknown as Record<string, unknown>;
  if (update["sessionUpdate"] !== "agent_message_chunk") return null;
  const content = update["content"] as Record<string, unknown> | null;
  if (content === null || typeof content !== "object") return null;
  return content["type"] === "text" && typeof content["text"] === "string"
    ? content["text"]
    : null;
}

/** The `thinking` variant OpenCode selected, from providerOptions["vibe-agent"]. */
export function thinkingOf(
  providerOptions: LanguageModelV3CallOptions["providerOptions"],
): string | null {
  const value = providerOptions?.["vibe-agent"];
  if (typeof value !== "object" || value === null) return null;
  const thinking = (value as Record<string, unknown>)["thinking"];
  return typeof thinking === "string" && thinking.length > 0 ? thinking : null;
}
