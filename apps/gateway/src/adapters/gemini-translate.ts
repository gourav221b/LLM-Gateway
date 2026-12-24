import { randomUUID } from "node:crypto";
import type { ChatCompletionRequest, ChatMessage } from "@llm-gateway/contracts";
import type { DispatchContext, DispatchError, DispatchJsonResult, StreamUsage, ToolCall } from "./types.js";

/*
 * Translation between OpenAI's chat format and Gemini's generateContent
 * format, kept free of I/O so it can be unit tested on its own.
 *
 * Tool calling maps as follows:
 *   tools[].function            -> tools[0].functionDeclarations[]
 *   tool_choice                 -> toolConfig.functionCallingConfig
 *   assistant message tool_calls -> model turn with functionCall parts
 *   role "tool" message         -> user turn with a functionResponse part
 *   reply functionCall parts    -> message.tool_calls (finish_reason "tool_calls")
 */

type GeminiPart =
  | { text: string }
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface GeminiCandidatePart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
}

export interface GeminiCandidate {
  content?: { parts?: GeminiCandidatePart[] };
  finishReason?: string;
}

export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // not JSON; caller decides how to wrap it
  }
  return undefined;
}

/**
 * Gemini accepts an OpenAPI-style subset of JSON Schema and rejects some
 * keywords that are common in OpenAI tool definitions. Strip those, at every
 * level, rather than failing the whole request.
 */
const UNSUPPORTED_SCHEMA_KEYS = new Set(["$schema", "additionalProperties", "$id", "$defs", "definitions"]);

export function sanitizeSchemaForGemini(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchemaForGemini);
  if (schema === null || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;
    out[key] = sanitizeSchemaForGemini(value);
  }
  return out;
}

export function toGeminiContents(messages: ChatMessage[]): GeminiContent[] {
  // A tool result only carries tool_call_id; Gemini wants the function's
  // name, so remember which name each earlier call id belonged to.
  const toolNameById = new Map<string, string>();
  const contents: GeminiContent[] = [];

  for (const m of messages) {
    if (m.role === "system") continue;

    let content: GeminiContent;
    if (m.role === "tool") {
      const name = m.name ?? (m.tool_call_id ? toolNameById.get(m.tool_call_id) : undefined) ?? "tool";
      const response = parseJsonObject(m.content ?? "") ?? { content: m.content ?? "" };
      content = { role: "user", parts: [{ functionResponse: { name, response } }] };
    } else if (m.role === "assistant") {
      const parts: GeminiPart[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const call of m.tool_calls ?? []) {
        toolNameById.set(call.id, call.function.name);
        parts.push({ functionCall: { name: call.function.name, args: parseJsonObject(call.function.arguments) ?? {} } });
      }
      if (parts.length === 0) parts.push({ text: "" });
      content = { role: "model", parts };
    } else {
      content = { role: "user", parts: [{ text: m.content ?? "" }] };
    }

    // Gemini expects turns to alternate; several tool results in a row (one
    // per parallel call) belong together in a single user turn.
    const previous = contents.at(-1);
    if (previous && previous.role === content.role) {
      previous.parts.push(...content.parts);
    } else {
      contents.push(content);
    }
  }

  return contents;
}

function systemInstruction(messages: ChatMessage[]): { parts: { text: string }[] } | undefined {
  const systemMessages = messages.filter((m) => m.role === "system");
  if (systemMessages.length === 0) return undefined;
  return { parts: systemMessages.map((m) => ({ text: m.content ?? "" })) };
}

export function toGeminiTools(request: ChatCompletionRequest): Record<string, unknown> {
  if (!request.tools || request.tools.length === 0) return {};

  const tools = [
    {
      functionDeclarations: request.tools.map((t) => ({
        name: t.function.name,
        ...(t.function.description ? { description: t.function.description } : {}),
        ...(t.function.parameters ? { parameters: sanitizeSchemaForGemini(t.function.parameters) } : {}),
      })),
    },
  ];

  const choice = request.tool_choice;
  let functionCallingConfig: Record<string, unknown> | undefined;
  if (choice === "auto") functionCallingConfig = { mode: "AUTO" };
  else if (choice === "none") functionCallingConfig = { mode: "NONE" };
  else if (choice && typeof choice === "object") {
    functionCallingConfig = { mode: "ANY", allowedFunctionNames: [choice.function.name] };
  }

  return { tools, ...(functionCallingConfig ? { toolConfig: { functionCallingConfig } } : {}) };
}

export function buildGeminiBody(ctx: DispatchContext): string {
  const body: Record<string, unknown> = {
    contents: toGeminiContents(ctx.request.messages),
    generationConfig: {
      maxOutputTokens: Math.min(ctx.request.max_tokens ?? ctx.maxTokensCap, ctx.maxTokensCap),
      temperature: ctx.request.temperature,
      topP: ctx.request.top_p,
      stopSequences: ctx.request.stop
        ? Array.isArray(ctx.request.stop)
          ? ctx.request.stop
          : [ctx.request.stop]
        : undefined,
    },
    ...toGeminiTools(ctx.request),
  };
  const instruction = systemInstruction(ctx.request.messages);
  if (instruction) body.systemInstruction = instruction;
  return JSON.stringify(body);
}

/** Maps Gemini's finishReason onto OpenAI's finish_reason values. */
export function toOpenAiFinishReason(geminiReason: string | undefined, hasToolCalls: boolean): string {
  if (hasToolCalls) return "tool_calls";
  switch (geminiReason) {
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    default:
      return "stop";
  }
}

function newToolCallId(): string {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

export function toolCallsFromParts(parts: GeminiCandidatePart[]): ToolCall[] {
  return parts
    .filter((p) => p.functionCall)
    .map((p) => ({
      id: newToolCallId(),
      type: "function" as const,
      function: { name: p.functionCall!.name, arguments: JSON.stringify(p.functionCall!.args ?? {}) },
    }));
}

export function textFromParts(parts: GeminiCandidatePart[]): string {
  return parts.map((p) => p.text ?? "").join("");
}

export function usageFromMetadata(usage: GeminiUsageMetadata | undefined): StreamUsage {
  const promptTokens = usage?.promptTokenCount ?? 0;
  const completionTokens = usage?.candidatesTokenCount ?? 0;
  return { promptTokens, completionTokens, totalTokens: usage?.totalTokenCount ?? promptTokens + completionTokens };
}

/** Normalizes a non-streaming generateContent reply, keeping any tool calls. */
export function fromGeminiResponse(json: {
  candidates?: GeminiCandidate[];
  usageMetadata?: GeminiUsageMetadata;
}): DispatchJsonResult {
  const candidate = json.candidates?.[0];
  if (!candidate) {
    throw { kind: "mid_stream_error", message: "empty candidates from provider" } satisfies DispatchError;
  }
  const parts = candidate.content?.parts ?? [];
  const toolCalls = toolCallsFromParts(parts);
  const text = textFromParts(parts);

  return {
    content: text === "" && toolCalls.length > 0 ? null : text,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    finishReason: toOpenAiFinishReason(candidate.finishReason, toolCalls.length > 0),
    usage: usageFromMetadata(json.usageMetadata),
  };
}

/**
 * Builds one OpenAI-style SSE chunk from a streamed Gemini candidate.
 * `toolCallIndexStart` keeps tool_call indexes increasing across chunks, as
 * OpenAI clients expect when they assemble streamed tool calls.
 */
export function toOpenAiStreamChunk(
  model: string,
  parts: GeminiCandidatePart[],
  finishReason: string | null,
  toolCallIndexStart: number,
): { raw: string; toolCallCount: number } {
  const text = textFromParts(parts);
  const toolCalls = toolCallsFromParts(parts);
  const delta: Record<string, unknown> = {};
  if (text) delta.content = text;
  if (toolCalls.length > 0) {
    delta.tool_calls = toolCalls.map((call, i) => ({ index: toolCallIndexStart + i, ...call }));
  }
  const chunk = {
    id: `gemini-${Date.now()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return { raw: `data: ${JSON.stringify(chunk)}\n\n`, toolCallCount: toolCalls.length };
}
