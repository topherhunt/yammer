// Anthropic (Claude) adapter for the frozen @yammer/shared LlmProvider interface,
// over the raw Messages API with fetch (no SDK). The turn envelope arrives as the
// input of the `yammer_turn` tool: a tool (not strict JSON output) because strict
// schemas must close every object, and our action items are left open on purpose
// (see yammerTurnJsonSchema). Before it, the model may call read-only lookup tools
// (LlmRequest.lookups), one per round; the adapter runs each and loops. When
// streaming, yammer_turn's input_json_delta fragments ARE the envelope's JSON text,
// which is the same stream shape the OpenAI adapter emits, so the relay parses both
// alike.

import {
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
  type Usage,
  zeroUsage,
} from "@yammer/shared";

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

/** A response content block. A lookup round's blocks are sent back verbatim. */
export interface AnthropicBlock {
  type: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
}

/** The subset of a Messages API response we read. */
export interface AnthropicMessageLike {
  stop_reason: string | null;
  content: AnthropicBlock[];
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

function addUsage(a: Usage, b: Usage): Usage {
  return {
    sttSeconds: a.sttSeconds + b.sttSeconds,
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

/** What one model call produced: the turn envelope, or a lookup to run first. */
export type AnthropicRound =
  | { kind: "turn"; chatMessage?: string; actions: unknown[] }
  | { kind: "lookup"; id: string; name: string; input: unknown };

/**
 * Read one finished message. Fails loudly on a refusal, a max_tokens truncation,
 * anything but exactly one tool call, or a malformed envelope -- a dropped turn
 * must be visible. Does NOT validate individual actions; the caller does.
 */
export function readAnthropicRound(message: AnthropicMessageLike): AnthropicRound {
  if (message.stop_reason === "refusal") {
    throw new Error("Claude refused the turn (stop_reason: refusal)");
  }
  if (message.stop_reason === "max_tokens") {
    throw new Error("Claude hit max_tokens before finishing the turn envelope");
  }
  const calls = message.content.filter((b) => b.type === "tool_use");
  if (calls.length === 0) {
    throw new Error(`Claude response contained no ${TURN_TOOL} tool call`);
  }
  if (calls.length > 1) {
    throw new Error(`Claude response contained ${calls.length} tool calls; expected one`);
  }
  const call = calls[0]!;
  if (call.name !== TURN_TOOL) {
    if (typeof call.id !== "string" || typeof call.name !== "string") {
      throw new Error("Claude lookup tool call is missing its id or name");
    }
    return { kind: "lookup", id: call.id, name: call.name, input: call.input };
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
  return { kind: "turn", chatMessage, actions };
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

interface ApiMessage {
  role: string;
  content: unknown;
}

export function createAnthropicLlmProvider(config: LlmProviderConfig): LlmProvider {
  const baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
  const effort =
    config.reasoningEffort ??
    (process.env.LLM_REASONING_EFFORT as LlmProviderConfig["reasoningEffort"]) ??
    "low";

  function requestBody(
    req: LlmRequest,
    messages: ApiMessage[],
    lookupsOpen: boolean,
    stream: boolean,
  ): Record<string, unknown> {
    const lookupTools = req.lookups
      ? req.lookups.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
        }))
      : [];
    return {
      model: req.model || config.model,
      max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
      // The system prompt (and the tool defs rendered before it) is identical every
      // turn, so cache it: turns during a dictation session read it at 0.1x.
      system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
      messages,
      // Lookup tools stay listed after the cap (earlier rounds reference them, and
      // the cached prefix stays stable); tool_choice is what closes them.
      tools: [
        ...lookupTools,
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
      // Every round must call a tool: a lookup or the envelope, one at a time so a
      // lookup's result is seen before the envelope is written. (Forcing a tool
      // also skips thinking.)
      tool_choice: lookupsOpen
        ? { type: "any", disable_parallel_tool_use: true }
        : { type: "tool", name: TURN_TOOL },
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

  /** Call the model round after round, running each lookup it asks for, until it
   * returns the turn envelope. */
  async function runTurn(
    req: LlmRequest,
    stream: boolean,
    call: (body: Record<string, unknown>) => Promise<AnthropicMessageLike>,
  ): Promise<LlmResult> {
    const lookups = req.lookups;
    const messages: ApiMessage[] = req.messages.map((m) => ({ role: m.role, content: m.content }));
    let usage: Usage = { ...zeroUsage };
    let lookupsRun = 0;
    let mustAnswer = false;
    for (;;) {
      const lookupsOpen = !mustAnswer && lookups !== undefined && lookupsRun < lookups.maxCalls;
      const message = await call(requestBody(req, messages, lookupsOpen, stream));
      usage = addUsage(usage, mapAnthropicUsage(message.usage));
      const round = readAnthropicRound(message);
      if (round.kind === "turn") {
        return { chatMessage: round.chatMessage, actions: round.actions, usage, raw: message };
      }
      if (!lookupsOpen) {
        throw new Error(`Claude called ${round.name}, which was not offered this round`);
      }
      if (!lookups.tools.some((t) => t.name === round.name)) {
        // With tool_choice "any", Haiku sometimes calls an action ("edit_text") as if
        // it were a tool. Tell it, then force the envelope.
        mustAnswer = true;
        messages.push(
          { role: "assistant", content: message.content },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: round.id,
                is_error: true,
                content: `${round.name} is not a tool. Put every action in ${TURN_TOOL}'s actions list.`,
              },
            ],
          },
        );
        continue;
      }
      const result = await lookups.run(round.name, round.input);
      lookupsRun++;
      messages.push(
        { role: "assistant", content: message.content },
        { role: "user", content: [{ type: "tool_result", tool_use_id: round.id, content: result }] },
      );
    }
  }

  /** One streamed round, rebuilt into a finished message. Only yammer_turn's input
   * fragments go to `onTextDelta`; a lookup's input is just collected. */
  async function streamRound(
    body: Record<string, unknown>,
    onTextDelta: (delta: string) => void,
  ): Promise<AnthropicMessageLike> {
    const res = await post(body);
    if (!res.body) throw new Error("Anthropic streaming response had no body");

    let message: AnthropicMessageLike | undefined;
    const inputJson = new Map<number, string>();
    for await (const event of parseSseData(res.body)) {
      switch (event.type) {
        case "message_start":
          message = { ...(event.message as AnthropicMessageLike), content: [] };
          break;
        case "content_block_start": {
          if (!message) throw new Error("Anthropic stream sent a content block before message_start");
          const block = event.content_block as AnthropicBlock;
          const index = event.index as number;
          if (block.type === "tool_use") {
            message.content[index] = { type: "tool_use", id: block.id, name: block.name };
            inputJson.set(index, "");
          } else if (block.type === "text") {
            message.content[index] = { type: "text", text: "" };
          } else {
            throw new Error(`Unexpected ${block.type} content block in a Claude turn`);
          }
          break;
        }
        case "content_block_delta": {
          if (!message) throw new Error("Anthropic stream sent a delta before message_start");
          const index = event.index as number;
          const block = message.content[index]!;
          const delta = event.delta as { type: string; partial_json?: string; text?: string };
          if (delta.type === "input_json_delta") {
            inputJson.set(index, inputJson.get(index)! + delta.partial_json!);
            if (block.name === TURN_TOOL) onTextDelta(delta.partial_json!);
          } else if (delta.type === "text_delta") {
            block.text += delta.text!;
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
    // Any other stop reason (max_tokens, refusal) is reported by readAnthropicRound,
    // not masked as a JSON error on the cut-off fragment.
    if (message.stop_reason === "tool_use") {
      for (const [index, json] of inputJson) {
        const block = message.content[index]!;
        try {
          // A tool with no parameters streams no input fragments.
          block.input = json === "" ? {} : JSON.parse(json);
        } catch (err) {
          throw new Error(`Claude ${block.name} input was not valid JSON: ${(err as Error).message}`);
        }
      }
    }
    return message;
  }

  return {
    async complete(req: LlmRequest): Promise<LlmResult> {
      return runTurn(req, false, async (body) => (await (await post(body)).json()) as AnthropicMessageLike);
    },

    async completeStreaming(
      req: LlmRequest,
      onTextDelta: (delta: string) => void,
    ): Promise<LlmResult> {
      return runTurn(req, true, (body) => streamRound(body, onTextDelta));
    },
  };
}
