// Anthropic (Claude) adapter for the frozen @yammer/shared LlmProvider interface,
// over the raw Messages API with fetch (no SDK). The turn envelope arrives as the
// input of ONE forced tool call, `yammer_turn`: a tool (not strict JSON output)
// because strict schemas must close every object, and our action items are left
// open on purpose (see yammerTurnJsonSchema). When streaming, the tool's
// input_json_delta fragments ARE the envelope's JSON text, which is the same
// stream shape the OpenAI adapter emits, so the turn relay parses both alike.

import { type LlmProvider, type LlmRequest, type LlmResult, type Usage } from "@yammer/shared";

import { type LlmProviderConfig, yammerTurnJsonSchema } from "./openai-llm";

const API_VERSION = "2026-10-21";
const DEFAULT_BASE_URL = "https://api.anthropic.com";
const TURN_TOOL = "yammer_turn";
// max_tokens is required by the API. Generous because one turn can insert a long
// passage; a turn that still hits it throws rather than applying a truncated envelope.
const DEFAULT_MAX_TOKENS = 8192;

/** Model ids served by this adapter rather than the OpenAI one. */
export function isAnthropicModel(model: string): boolean {
  return model.startsWith("claude-");
}

/** The subset of a Messages API `usage` object we read. */
export interface AnthropicUsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** The subset of a Messages API response we read. */
export interface AnthropicMessageLike {
  stop_reason: string | null;
  content: { type: string; name?: string; input?: unknown }[];
  usage: AnthropicUsageLike;
}

/**
 * Map Messages API usage onto the shared Usage type. Anthropic reports
 * `input_tokens` as only the uncached remainder, so the full input is the sum of
 * all three input fields (matching the shared "inputTokens includes cached"
 * convention). Cache WRITES are counted at the base input rate downstream though
 * they bill at 1.25x -- Usage has no field for them.
 */
export function mapAnthropicUsage(usage: AnthropicUsageLike): Usage {
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  return {
    sttSeconds: 0,
    inputTokens: usage.input_tokens + cacheRead + cacheWrite,
    cachedInputTokens: cacheRead,
    outputTokens: usage.output_tokens,
  };
}

/**
 * Extract the envelope from a finished message. Fails loudly on a refusal, a
 * max_tokens truncation, a missing tool call, or a malformed envelope -- a dropped
 * turn must be visible. Does NOT validate individual actions; the caller does.
 */
export function parseAnthropicMessage(message: AnthropicMessageLike): LlmResult {
  if (message.stop_reason === "refusal") {
    throw new Error("Claude refused the turn (stop_reason: refusal)");
  }
  if (message.stop_reason === "max_tokens") {
    throw new Error("Claude hit max_tokens before finishing the turn envelope");
  }
  const call = message.content.find((b) => b.type === "tool_use" && b.name === TURN_TOOL);
  if (!call) {
    throw new Error(`Claude response contained no ${TURN_TOOL} tool call`);
  }
  const input = call.input;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error(`Claude ${TURN_TOOL} input was not an object`);
  }
  const envelope = input as { chatMessage?: unknown; actions?: unknown };

  // No actions array = a chat-only turn, same as the OpenAI adapter.
  const actions = Array.isArray(envelope.actions) ? envelope.actions : [];
  let chatMessage: string | undefined;
  if (envelope.chatMessage !== undefined && envelope.chatMessage !== null) {
    if (typeof envelope.chatMessage !== "string") {
      throw new Error("Claude response \"chatMessage\" was not a string");
    }
    chatMessage = envelope.chatMessage;
  }

  return { chatMessage, actions, usage: mapAnthropicUsage(message.usage), raw: message };
}

/** Split an SSE byte stream into the parsed JSON of each `data:` payload. */
export async function* parseSseData(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let boundary;
    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) yield JSON.parse(data) as Record<string, unknown>;
    }
  }
}

export function createAnthropicLlmProvider(config: LlmProviderConfig): LlmProvider {
  const baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
  const effort =
    config.reasoningEffort ??
    (process.env.LLM_REASONING_EFFORT as LlmProviderConfig["reasoningEffort"]) ??
    "low";

  function requestBody(req: LlmRequest, stream: boolean): Record<string, unknown> {
    return {
      model: req.model || config.model,
      max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
      // The system prompt (and the tool def rendered before it) is identical every
      // turn, so cache it: turns during a dictation session read it at 0.1x.
      system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
      messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      tools: [
        {
          name: TURN_TOOL,
          description:
            "Return this turn's result: an optional chat message plus the ordered list of actions to apply.",
          input_schema: yammerTurnJsonSchema,
          // Without this the API buffers each parameter whole, so chatMessage
          // would not stream token by token.
          ...(stream ? { eager_input_streaming: true } : {}),
        },
      ],
      // Forced: every turn must produce the envelope. (This also skips thinking.)
      tool_choice: { type: "tool", name: TURN_TOOL },
      output_config: { effort },
      ...(stream ? { stream: true } : {}),
    };
  }

  async function post(body: Record<string, unknown>): Promise<Response> {
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": config.apiKey,
        "anthropic-version": API_VERSION,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Anthropic API ${res.status}: ${await res.text()}`);
    }
    return res;
  }

  return {
    async complete(req: LlmRequest): Promise<LlmResult> {
      const res = await post(requestBody(req, false));
      return parseAnthropicMessage((await res.json()) as AnthropicMessageLike);
    },

    async completeStreaming(
      req: LlmRequest,
      onTextDelta: (delta: string) => void,
    ): Promise<LlmResult> {
      const res = await post(requestBody(req, true));
      if (!res.body) throw new Error("Anthropic streaming response had no body");

      let message: AnthropicMessageLike | undefined;
      let json = "";
      let toolIndex: number | undefined;
      for await (const event of parseSseData(res.body)) {
        switch (event.type) {
          case "message_start":
            message = { ...(event.message as AnthropicMessageLike), content: [] };
            break;
          case "content_block_start": {
            const block = event.content_block as { type: string; name?: string };
            if (block.type === "tool_use" && block.name === TURN_TOOL) {
              toolIndex = event.index as number;
            }
            break;
          }
          case "content_block_delta": {
            const delta = event.delta as { type: string; partial_json?: string };
            if (event.index === toolIndex && delta.type === "input_json_delta") {
              json += delta.partial_json;
              onTextDelta(delta.partial_json!);
            }
            break;
          }
          case "message_delta": {
            if (!message) throw new Error("Anthropic stream sent message_delta before message_start");
            const delta = event.delta as { stop_reason: string | null };
            const usage = event.usage as Partial<AnthropicUsageLike>;
            message.stop_reason = delta.stop_reason;
            // message_delta usage is cumulative; it carries the final output count.
            message.usage = { ...message.usage, ...usage };
            break;
          }
          case "error":
            throw new Error(`Anthropic stream error: ${JSON.stringify(event.error)}`);
        }
      }
      if (!message) throw new Error("Anthropic stream ended without a message");
      // Any other stop reason (max_tokens, refusal) is reported by the parse below,
      // not masked as a JSON error on the cut-off fragment.
      if (toolIndex !== undefined && message.stop_reason === "tool_use") {
        let input: unknown;
        try {
          input = JSON.parse(json);
        } catch (err) {
          throw new Error(`Claude ${TURN_TOOL} input was not valid JSON: ${(err as Error).message}`);
        }
        message.content.push({ type: "tool_use", name: TURN_TOOL, input });
      }
      return parseAnthropicMessage(message);
    },
  };
}
