// OpenAI (GPT-5.6 Luna/Terra) adapter for the frozen @yammer/shared LlmProvider
// interface, via the Responses API with JSON-schema structured output. The
// provider itself validates nothing beyond "is this a well-formed envelope" --
// callers validate each action against actionSchema from @yammer/shared. All
// OpenAI-specific code stays inside this file.

import OpenAI from "openai";
import type { ResponseCreateParamsNonStreaming } from "openai/resources/responses/responses";
import {
  llmActionTypes,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
  type Usage,
  zeroUsage,
} from "@yammer/shared";

/** Config for a real LLM provider (OpenAI or Anthropic). */
export interface LlmProviderConfig {
  apiKey: string;
  /** Default model id, e.g. "claude-haiku-5-5" or "gpt-5.6-luna". */
  model: string;
  /** Override the API base URL (OpenRouter, a proxy, tests). */
  baseUrl?: string;
  /** Reasoning effort (OpenAI `reasoning.effort`, Anthropic `output_config.effort`).
   * Lower = far lower latency at some cost to hard-reasoning accuracy. A UI turn
   * (map speech -> actions) is not a hard reasoning task, so we default LOW, not
   * the model's heavier default. Raise to "medium" if action accuracy slips. */
  reasoningEffort?: "low" | "medium" | "high";
}

// The structured-output contract sent to the Responses API. It pins the
// envelope shape { chatMessage?, actions[] }; the per-action union is left open
// here on purpose (each action carries a `type` discriminator) because the
// authoritative gate is the caller's Zod validation against actionSchema, and
// the full discriminated union is not expressible under strict Structured
// Outputs. The system prompt (assembled at the edge) carries the action catalog.
export const yammerTurnJsonSchema: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["actions"],
  properties: {
    chatMessage: {
      type: "string",
      description:
        "Optional chat message to the user. Use sparingly -- omit for routine, uncontroversial actions.",
    },
    actions: {
      type: "array",
      description:
        "The structured actions to apply this turn, in order. May be empty.",
      items: {
        type: "object",
        required: ["type"],
        properties: {
          type: {
            type: "string",
            // Without the enum, Haiku sometimes files its question as {"type":"chatMessage"}.
            enum: llmActionTypes,
            description: "The action discriminator, e.g. \"edit_text\".",
          },
        },
      },
    },
  },
};

/** The subset of an OpenAI Responses `usage` object we read. Kept structural so
 * the mapping is unit-testable without constructing a full SDK response. */
export interface OpenAiUsageLike {
  input_tokens: number;
  output_tokens: number;
  input_tokens_details?: { cached_tokens?: number };
}

/** The subset of an OpenAI Responses object we read. */
export interface OpenAiResponseLike {
  /** SDK convenience getter: the concatenated output text. */
  output_text: string;
  usage?: OpenAiUsageLike;
}

/**
 * Map an OpenAI Responses `usage` block onto the shared Usage type. `inputTokens`
 * is the full input count (which *includes* the cached tokens); `cachedInputTokens`
 * is the cached subset, priced at a discount downstream. STT is not an LLM concern,
 * so `sttSeconds` is 0. Throws if usage is absent -- we cannot report spend without it.
 */
export function mapOpenAiUsage(usage: OpenAiUsageLike | undefined): Usage {
  if (!usage) {
    throw new Error("OpenAI response is missing token usage; cannot report spend");
  }
  return {
    sttSeconds: 0,
    inputTokens: usage.input_tokens,
    cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? 0,
    outputTokens: usage.output_tokens,
  };
}

/**
 * Extract and shape the structured envelope from an OpenAI Responses object.
 * Surfaces malformed output loudly (empty text, non-JSON, wrong shape) instead of
 * degrading -- a dropped turn must be visible, not silent. Does NOT validate the
 * individual actions; the caller does that against actionSchema.
 */
export function parseOpenAiResponse(response: OpenAiResponseLike): LlmResult {
  const text = response.output_text;
  if (typeof text !== "string" || text.trim() === "") {
    throw new Error("OpenAI response contained no output text");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `OpenAI response was not valid JSON: ${(err as Error).message}`,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("OpenAI response JSON was not an object");
  }

  const envelope = parsed as { chatMessage?: unknown; actions?: unknown };

  // A response with no actions array is a CHAT-ONLY turn (the model chose to just
  // talk -- exactly what we ask it to do for chit-chat). Treat it as an empty action
  // list, never a hard failure: throwing here 502s the whole turn, which is how a
  // perfectly-valid "just replying" response was breaking the conversation.
  const actions = Array.isArray(envelope.actions) ? envelope.actions : [];

  let chatMessage: string | undefined;
  if (envelope.chatMessage !== undefined && envelope.chatMessage !== null) {
    if (typeof envelope.chatMessage !== "string") {
      throw new Error("OpenAI response \"chatMessage\" was not a string");
    }
    chatMessage = envelope.chatMessage;
  }

  return {
    chatMessage,
    actions,
    usage: mapOpenAiUsage(response.usage),
    raw: response,
  };
}

/**
 * Build the default LLM provider (OpenAI Responses API, structured output).
 * The returned provider validates nothing itself -- callers validate actions
 * against actionSchema from @yammer/shared.
 */
export function createLlmProvider(config: LlmProviderConfig): LlmProvider {
  const client = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseUrl });
  // Latency knobs, config-first then env, with UI-tuned defaults. Turns run in the
  // interactive voice loop, so we bias hard toward responsiveness.
  const reasoningEffort =
    config.reasoningEffort ??
    (process.env.LLM_REASONING_EFFORT as LlmProviderConfig["reasoningEffort"]) ??
    "low";

  function baseParams(req: LlmRequest): ResponseCreateParamsNonStreaming {
    return {
      // Per-request model wins; config.model is the default.
      model: req.model || config.model,
      // Not carried over by previous_response_id, so every round resends it.
      instructions: req.system,
      input: req.messages.map((m) => ({ role: m.role, content: m.content })),
      // Cut latency: keep the model's "thinking" short for these routine
      // speech -> action turns rather than the heavier default effort.
      reasoning: { effort: reasoningEffort },
      // Cap output tokens when the caller sets a ceiling (the eval budget
      // harness does), so the most expensive dimension can't run to the model
      // default. Omitted entirely when unset -- the model's default applies.
      ...(req.maxTokens !== undefined ? { max_output_tokens: req.maxTokens } : {}),
      text: {
        format: {
          type: "json_schema",
          name: "yammer_turn",
          schema: yammerTurnJsonSchema,
          strict: false,
        },
      },
      ...(req.lookups
        ? {
            tools: req.lookups.tools.map((t) => ({
              type: "function" as const,
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
              strict: false,
            })),
            parallel_tool_calls: false,
          }
        : {}),
    };
  }

  /** Call the model round after round, running each lookup (function call) it asks
   * for, until it answers with the envelope as output text. */
  async function runTurn(
    req: LlmRequest,
    round: (params: ResponseCreateParamsNonStreaming) => Promise<OpenAI.Responses.Response>,
  ): Promise<LlmResult> {
    const lookups = req.lookups;
    let params = baseParams(req);
    let usage: Usage = { ...zeroUsage };
    let lookupsRun = 0;
    for (;;) {
      const lookupsOpen = lookups !== undefined && lookupsRun < lookups.maxCalls;
      const response = await round({
        ...params,
        ...(lookups ? { tool_choice: lookupsOpen ? ("auto" as const) : ("none" as const) } : {}),
      });
      usage = addUsage(usage, mapOpenAiUsage(response.usage));
      const calls = response.output.filter((item) => item.type === "function_call");
      if (calls.length === 0) return { ...parseOpenAiResponse(response), usage };
      if (calls.length > 1) {
        throw new Error(`OpenAI response contained ${calls.length} function calls; expected one`);
      }
      const call = calls[0]!;
      if (!lookupsOpen || !lookups.tools.some((t) => t.name === call.name)) {
        throw new Error(`OpenAI called ${call.name}, which was not offered this round`);
      }
      let input: unknown;
      try {
        input = call.arguments === "" ? {} : JSON.parse(call.arguments);
      } catch (err) {
        throw new Error(`OpenAI ${call.name} arguments were not valid JSON: ${(err as Error).message}`);
      }
      const result = await lookups.run(call.name, input);
      lookupsRun++;
      params = {
        ...params,
        previous_response_id: response.id,
        input: [{ type: "function_call_output", call_id: call.call_id, output: result }],
      };
    }
  }

  return {
    async complete(req: LlmRequest): Promise<LlmResult> {
      return runTurn(req, (params) => client.responses.create(params));
    },

    async completeStreaming(
      req: LlmRequest,
      onTextDelta: (delta: string) => void,
    ): Promise<LlmResult> {
      // Same rounds as complete(), but streamed: forward each output-text delta (only
      // the envelope round has any) as it arrives.
      return runTurn(req, async (params) => {
        const stream = await client.responses.create({ ...params, stream: true });
        let finalResponse: OpenAI.Responses.Response | undefined;
        // Accumulate the deltas ourselves: the `response.completed` event's response
        // object does NOT reliably carry the aggregated `output_text` (that's a
        // convenience field on the non-streaming response), so we rebuild it from the
        // stream and inject it -- otherwise the final parse sees "no output text".
        let accumulated = "";
        for await (const event of stream as AsyncIterable<StreamEvent>) {
          if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
            accumulated += event.delta;
            onTextDelta(event.delta);
          } else if (event.type === "response.completed" && event.response) {
            finalResponse = event.response as OpenAI.Responses.Response;
          }
        }
        if (finalResponse === undefined) {
          throw new Error("OpenAI stream ended without a completed response");
        }
        const outputText =
          typeof finalResponse.output_text === "string" && finalResponse.output_text.trim() !== ""
            ? finalResponse.output_text
            : accumulated;
        return { ...finalResponse, output_text: outputText };
      });
    },
  };
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    sttSeconds: a.sttSeconds + b.sttSeconds,
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

/** The subset of Responses streaming events we consume. */
interface StreamEvent {
  type: string;
  delta?: unknown;
  response?: unknown;
}

/**
 * A deterministic LLM provider for tests: it replays canned results in order,
 * so a reducer/turn-loop test can drive an end-to-end flow with no network and
 * no spend. Never calls a real model. Throws once the canned results are
 * exhausted, so a test that makes more turns than it staged fails loudly.
 */
export class MockLlmProvider implements LlmProvider {
  private index = 0;

  constructor(private readonly cannedResults: LlmResult[] = []) {}

  async complete(_req: LlmRequest): Promise<LlmResult> {
    const next = this.cannedResults[this.index];
    if (next === undefined) {
      throw new Error(
        `MockLlmProvider has no canned result for call #${this.index + 1} ` +
          `(only ${this.cannedResults.length} staged)`,
      );
    }
    this.index++;
    return next;
  }

  /** Streams the canned result's JSON in chunks so the streaming path is exercised
   * with no network. */
  async completeStreaming(
    req: LlmRequest,
    onTextDelta: (delta: string) => void,
  ): Promise<LlmResult> {
    const result = await this.complete(req);
    const json = JSON.stringify({
      ...(result.chatMessage !== undefined ? { chatMessage: result.chatMessage } : {}),
      actions: result.actions,
    });
    const step = Math.max(1, Math.ceil(json.length / 4));
    for (let i = 0; i < json.length; i += step) onTextDelta(json.slice(i, i + step));
    return result;
  }
}
