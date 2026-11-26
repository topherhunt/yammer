import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createAnthropicLlmProvider,
  isAnthropicModel,
  mapAnthropicUsage,
  parseAnthropicMessage,
  type AnthropicMessageLike,
} from "./anthropic-llm";
import { createLlmProviderForModel } from "./select-llm";

const usage = { input_tokens: 40, output_tokens: 25, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 };

function message(input: unknown, stop_reason = "tool_use"): AnthropicMessageLike {
  return { stop_reason, content: [{ type: "tool_use", name: "yammer_turn", input }], usage };
}

/** Stub global fetch with one canned response; returns the mock to inspect calls. */
function stubFetch(response: Response) {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** An SSE response whose body arrives in the given raw chunks. */
function sseResponse(chunks: string[]): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(enc.encode(c));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const sse = (obj: Record<string, unknown>) => `event: ${String(obj.type)}\ndata: ${JSON.stringify(obj)}\n\n`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isAnthropicModel", () => {
  it("routes claude-* ids to Anthropic and everything else to OpenAI", () => {
    expect(isAnthropicModel("claude-haiku-5-5")).toBe(true);
    expect(isAnthropicModel("gpt-5.6-luna")).toBe(false);
  });
});

describe("mapAnthropicUsage", () => {
  it("sums uncached, cache-read and cache-write tokens into inputTokens and reports reads as cached", () => {
    expect(
      mapAnthropicUsage({ input_tokens: 40, output_tokens: 25, cache_read_input_tokens: 3000, cache_creation_input_tokens: 500 }),
    ).toEqual({ sttSeconds: 0, inputTokens: 3540, cachedInputTokens: 3000, outputTokens: 25 });
  });

  it("treats absent or null cache fields as zero", () => {
    expect(mapAnthropicUsage({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: null })).toEqual({
      sttSeconds: 0,
      inputTokens: 10,
      cachedInputTokens: 0,
      outputTokens: 5,
    });
  });
});

describe("parseAnthropicMessage", () => {
  it("extracts chatMessage and actions from the yammer_turn tool input", () => {
    const result = parseAnthropicMessage(message({ chatMessage: "Done.", actions: [{ type: "undo" }] }));
    expect(result.chatMessage).toBe("Done.");
    expect(result.actions).toEqual([{ type: "undo" }]);
    expect(result.usage.cachedInputTokens).toBe(3000);
  });

  it("treats a missing actions array as a chat-only turn", () => {
    const result = parseAnthropicMessage(message({ chatMessage: "Hi!" }));
    expect(result.actions).toEqual([]);
  });

  it("throws on a refusal", () => {
    expect(() => parseAnthropicMessage(message({}, "refusal"))).toThrow(/refused/);
  });

  it("throws on max_tokens truncation instead of applying a partial envelope", () => {
    expect(() => parseAnthropicMessage(message({ actions: [] }, "max_tokens"))).toThrow(/max_tokens/);
  });

  it("throws when there is no yammer_turn tool call", () => {
    expect(() =>
      parseAnthropicMessage({ stop_reason: "end_turn", content: [{ type: "text" }], usage }),
    ).toThrow(/no yammer_turn tool call/);
  });

  it("throws when chatMessage is not a string", () => {
    expect(() => parseAnthropicMessage(message({ chatMessage: 7, actions: [] }))).toThrow(/not a string/);
  });
});

describe("createAnthropicLlmProvider.complete", () => {
  it("POSTs a forced yammer_turn tool call with a cached system prompt and maps the reply", async () => {
    const fetchMock = stubFetch(Response.json(message({ actions: [{ type: "scroll" }] })));
    const provider = createAnthropicLlmProvider({ apiKey: "sk-ant", model: "claude-haiku-5-5", reasoningEffort: "low" });

    const result = await provider.complete({ system: "SYS", messages: [{ role: "user", content: "hi" }], model: "" });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("sk-ant");
    expect(headers["anthropic-version"]).toBe("2026-10-21");
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe("claude-haiku-5-5"); // config model when the request omits one
    expect(body.system).toEqual([{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]);
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(body.tool_choice).toEqual({ type: "tool", name: "yammer_turn" });
    expect(body.tools[0].name).toBe("yammer_turn");
    expect(body.tools[0].eager_input_streaming).toBeUndefined();
    expect(body.output_config).toEqual({ effort: "low" });
    expect(body.temperature).toBeUndefined();
    expect(body.stream).toBeUndefined();
    expect(result.actions).toEqual([{ type: "scroll" }]);
  });

  it("passes maxTokens through as max_tokens and lets the request model win", async () => {
    const fetchMock = stubFetch(Response.json(message({ actions: [] })));
    const provider = createAnthropicLlmProvider({ apiKey: "k", model: "claude-haiku-5-5" });
    await provider.complete({ system: "s", messages: [], model: "claude-sonnet-5-5", maxTokens: 600 });
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body.max_tokens).toBe(600);
    expect(body.model).toBe("claude-sonnet-5-5");
  });

  it("throws with the status and body on an HTTP error", async () => {
    stubFetch(new Response('{"error":{"type":"overloaded_error"}}', { status: 529 }));
    const provider = createAnthropicLlmProvider({ apiKey: "k", model: "claude-haiku-5-5" });
    await expect(provider.complete({ system: "s", messages: [], model: "" })).rejects.toThrow(
      /Anthropic API 529: .*overloaded_error/,
    );
  });
});

describe("createAnthropicLlmProvider.completeStreaming", () => {
  const start = { type: "message_start", message: { stop_reason: null, content: [], usage: { input_tokens: 40, output_tokens: 1, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 } } };
  const toolStart = { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "yammer_turn", input: {} } };
  const frag = (partial_json: string) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } });
  const end = (stop_reason: string) => ({ type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 42 } });

  it("forwards the envelope JSON fragments in order and returns the parsed turn with final usage", async () => {
    // One event split across chunk boundaries, to exercise the SSE buffering.
    const body = [start, toolStart, frag('{"chatMessage":"He'), frag('llo","actions":[{"type":"undo"}]}'), { type: "content_block_stop", index: 0 }, end("tool_use"), { type: "message_stop" }]
      .map(sse)
      .join("");
    const fetchMock = stubFetch(sseResponse([body.slice(0, 333), body.slice(333)]));
    const provider = createAnthropicLlmProvider({ apiKey: "k", model: "claude-haiku-5-5" });

    const deltas: string[] = [];
    const result = await provider.completeStreaming!({ system: "s", messages: [], model: "" }, (d) => deltas.push(d));

    expect(deltas.join("")).toBe('{"chatMessage":"Hello","actions":[{"type":"undo"}]}');
    expect(result.chatMessage).toBe("Hello");
    expect(result.actions).toEqual([{ type: "undo" }]);
    expect(result.usage).toEqual({ sttSeconds: 0, inputTokens: 3040, cachedInputTokens: 3000, outputTokens: 42 });
    const sent = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(sent.stream).toBe(true);
    expect(sent.tools[0].eager_input_streaming).toBe(true);
  });

  it("reports a max_tokens cut-off as such, not as a JSON parse error", async () => {
    stubFetch(sseResponse([[start, toolStart, frag('{"actions":[{"type":"ins'), end("max_tokens")].map(sse).join("")]));
    const provider = createAnthropicLlmProvider({ apiKey: "k", model: "claude-haiku-5-5" });
    await expect(provider.completeStreaming!({ system: "s", messages: [], model: "" }, () => {})).rejects.toThrow(/max_tokens/);
  });

  it("throws on an in-stream error event", async () => {
    stubFetch(sseResponse([[start, { type: "error", error: { type: "overloaded_error" } }].map(sse).join("")]));
    const provider = createAnthropicLlmProvider({ apiKey: "k", model: "claude-haiku-5-5" });
    await expect(provider.completeStreaming!({ system: "s", messages: [], model: "" }, () => {})).rejects.toThrow(
      /stream error.*overloaded_error/,
    );
  });
});

describe("createLlmProviderForModel", () => {
  it("throws naming the missing key for the model's vendor", () => {
    expect(() => createLlmProviderForModel("claude-haiku-5-5", { openai: "sk", anthropic: undefined })).toThrow(
      /ANTHROPIC_API_KEY is required/,
    );
    expect(() => createLlmProviderForModel("gpt-5.6-luna", { openai: undefined, anthropic: "sk-ant" })).toThrow(
      /OPENAI_API_KEY is required/,
    );
  });
});
