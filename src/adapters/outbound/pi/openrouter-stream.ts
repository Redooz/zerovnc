import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type AssistantMessageEvent,
  type ImageContent,
  type Message,
  type TextContent,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { ModelCallError, isFallbackEligible } from "../../../application/ports/model-call-error.ts";
import type { ModelCallEvent } from "../../../application/ports/model-call-observer.ts";
import type { OpenRouterClient, ToolChatCall, ToolChatReply, WireMessage, WireTool } from "../openrouter/openrouter-client.ts";
import { PI_API, PI_PROVIDER, zeroUsage } from "./pi-transcript-mapper.ts";

export interface OpenRouterStreamOptions {
  readonly client: Pick<OpenRouterClient, "completeWithTools">;
  readonly primaryModel: string;
  readonly fallbackModel: string | null;
  readonly promptVersion: string;
  readonly maxTokens: number;
  readonly remainingMs: () => number;
  readonly cacheBreakpoint: (model: string) => boolean;
  readonly onCall: (event: ModelCallEvent) => void;
}

type PlannerCallOutcome =
  | { readonly ok: true; readonly reply: ToolChatReply; readonly fallbackReason: string | null }
  | { readonly ok: false; readonly error: unknown; readonly fallbackReason: string | null };

export function toWireMessages(context: TranscriptContext, cacheBreakpoint: boolean): WireMessage[] {
  const out: WireMessage[] = [];
  const system = getCurrentSystemPrompt(context.messages);
  if (system !== "") {
    out.push({
      role: "system",
      content: cacheBreakpoint ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] : system,
    });
  }
  for (const message of context.messages as readonly Message[]) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      out.push({ role: "user", content: typeof message.content === "string" ? message.content : textOf(message.content) });
    } else if (message.role === "assistant") {
      const text = textOf(message.content.filter((part): part is TextContent => part.type === "text"));
      const calls = message.content.filter((part): part is ToolCall => part.type === "toolCall");
      out.push({
        role: "assistant",
        content: text === "" ? null : text,
        ...(calls.length > 0
          ? { tool_calls: calls.map((call) => ({ id: call.id, type: "function" as const, function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) }
          : {}),
      });
    } else if (message.role === "toolResult") {
      out.push({ role: "tool", tool_call_id: message.toolCallId, content: textOf(message.content) });
    }
  }
  return out;
}

export function toWireTools(context: TranscriptContext): WireTool[] {
  return getCurrentTools(context.messages).map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters as Record<string, unknown> },
  }));
}

function textOf(parts: readonly (TextContent | ImageContent)[]): string {
  return parts
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

export function createOpenRouterStreamFn(options: OpenRouterStreamOptions): StreamFn {
  return (model, context, streamOptions) => {
    const stream = createAssistantMessageEventStream();
    void drive(options, model.id, context, streamOptions?.signal, stream);
    return stream;
  };
}

async function drive(
  options: OpenRouterStreamOptions,
  requestedModel: string,
  context: TranscriptContext,
  callerSignal: AbortSignal | undefined,
  stream: ReturnType<typeof createAssistantMessageEventStream>,
): Promise<void> {
  const signal = callerSignal ?? new AbortController().signal;
  const partial: AssistantMessage = {
    role: "assistant",
    content: [],
    api: PI_API,
    provider: PI_PROVIDER,
    model: options.primaryModel,
    usage: zeroUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
  const push = (event: AssistantMessageEvent): void => stream.push(event);
  push({ type: "start", partial });

  let fallbackReason: string | null = null;
  try {
    const called = await callPlannerWithFallback(options, context, signal);
    fallbackReason = called.fallbackReason;
    if (!called.ok) throw called.error;
    const { reply } = called;
    emitReplyEvents(partial, reply, push);
    partial.usage = toPiUsage(reply);
    partial.model = reply.servedBy;
    partial.stopReason = reply.toolCalls.length > 0 ? "toolUse" : reply.finishReason === "length" ? "length" : "stop";
    options.onCall(callEvent(options, requestedModel, reply.servedBy, fallbackReason, reply));
    push({
      type: "done",
      reason: partial.stopReason === "length" ? "length" : partial.stopReason === "toolUse" ? "toolUse" : "stop",
      message: partial,
    });
  } catch (error) {
    const kind = error instanceof ModelCallError ? error.kind : "unexpected";
    const aborted = signal.aborted;
    const failure: AssistantMessage = {
      ...partial,
      stopReason: aborted ? "aborted" : "error",
      errorMessage: aborted ? "request cancelled" : `planner model call failed (${kind})`,
    };
    options.onCall(failureEvent(options, requestedModel, fallbackReason, kind));
    push({ type: "error", reason: aborted ? "aborted" : "error", error: failure });
  }
}

async function callPlannerWithFallback(
  options: OpenRouterStreamOptions,
  context: TranscriptContext,
  signal: AbortSignal,
): Promise<PlannerCallOutcome> {
  const attempt = (model: string): Promise<ToolChatReply> => {
    const call: ToolChatCall = {
      model,
      messages: toWireMessages(context, options.cacheBreakpoint(model)),
      tools: toWireTools(context),
      signal,
      timeoutMs: Math.max(1, options.remainingMs()),
      maxTokens: options.maxTokens,
    };
    return options.client.completeWithTools(call);
  };
  try {
    return { ok: true, reply: await attempt(options.primaryModel), fallbackReason: null };
  } catch (error) {
    if (!isFallbackEligible(error) || signal.aborted || options.fallbackModel === null) {
      return { ok: false, error, fallbackReason: null };
    }
    const fallbackReason = `${options.primaryModel}: ${error.kind}`;
    try {
      return { ok: true, reply: await attempt(options.fallbackModel), fallbackReason };
    } catch (fallbackError) {
      return { ok: false, error: fallbackError, fallbackReason };
    }
  }
}

function emitReplyEvents(
  partial: AssistantMessage,
  reply: ToolChatReply,
  push: (event: AssistantMessageEvent) => void,
): void {
  if (reply.content !== null) {
    const index = partial.content.length;
    const text: TextContent = { type: "text", text: "" };
    partial.content.push(text);
    push({ type: "text_start", contentIndex: index, partial });
    text.text = reply.content;
    push({ type: "text_delta", contentIndex: index, delta: reply.content, partial });
    push({ type: "text_end", contentIndex: index, content: reply.content, partial });
  }
  for (const call of reply.toolCalls) {
    const index = partial.content.length;
    const toolCall: ToolCall = { type: "toolCall", id: call.id, name: call.name, arguments: parseArguments(call.arguments) };
    partial.content.push(toolCall);
    push({ type: "toolcall_start", contentIndex: index, partial });
    push({ type: "toolcall_delta", contentIndex: index, delta: call.arguments, partial });
    push({ type: "toolcall_end", contentIndex: index, toolCall, partial });
  }
}

function toPiUsage(reply: ToolChatReply): AssistantMessage["usage"] {
  const input = reply.promptTokens ?? 0;
  const output = reply.completionTokens ?? 0;
  return {
    input,
    output,
    cacheRead: reply.cacheReadTokens ?? 0,
    cacheWrite: reply.cacheWriteTokens ?? 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: reply.costUsd ?? 0 },
  };
}

function parseArguments(raw: string): ToolCall["arguments"] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as ToolCall["arguments"];
  } catch {
  }
  return { _raw: raw };
}

function callEvent(
  options: OpenRouterStreamOptions,
  configuredModel: string,
  servedBy: string,
  fallbackReason: string | null,
  reply: { promptTokens: number | null; completionTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; costUsd: number | null; latencyMs: number },
): ModelCallEvent {
  return {
    role: "planner",
    observationId: null,
    questionId: null,
    configuredModel,
    servedBy,
    promptVersion: options.promptVersion,
    fallbackReason,
    promptTokens: reply.promptTokens,
    completionTokens: reply.completionTokens,
    cacheReadTokens: reply.cacheReadTokens,
    cacheWriteTokens: reply.cacheWriteTokens,
    costUsd: reply.costUsd,
    latencyMs: reply.latencyMs,
    outcome: "ok",
    failure: null,
  };
}

function failureEvent(options: OpenRouterStreamOptions, configuredModel: string, fallbackReason: string | null, failure: string): ModelCallEvent {
  return {
    role: "planner",
    observationId: null,
    questionId: null,
    configuredModel,
    servedBy: null,
    promptVersion: options.promptVersion,
    fallbackReason,
    promptTokens: null,
    completionTokens: null,
    costUsd: null,
    latencyMs: null,
    outcome: "failed",
    failure,
  };
}
