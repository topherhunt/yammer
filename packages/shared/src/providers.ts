// Pluggable seams for everything external. No provider-specific code may leak
// past these interfaces into domain logic. Swapping a model or search vendor is
// a config change, not a code change.

/** Token/audio accounting for one turn, used by the per-document spend meter. */
export interface Usage {
  sttSeconds: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export const zeroUsage: Usage = {
  sttSeconds: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
};

export interface LlmMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

/** A read-only tool the model may call mid-turn (e.g. list_documents). */
export interface LookupTool {
  name: string;
  description: string;
  /** JSON Schema of the tool's input. */
  inputSchema: Record<string, unknown>;
}

/** Lookups offered on one turn. The provider calls `run` for each call the model
 * makes, feeds the returned text back, and loops until the model returns the turn;
 * after `maxCalls` lookups it forces the turn. A throw from `run` fails the turn. */
export interface LookupTools {
  tools: LookupTool[];
  maxCalls: number;
  run(name: string, input: unknown): Promise<string>;
}

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  model: string;
  /**
   * Hard ceiling on output tokens for this call (maps to OpenAI
   * `max_output_tokens`). Lets a caller cap the most expensive dimension of a
   * request -- the live-eval budget harness passes the same conservative output
   * ceiling it projects, so a single case can never overshoot the cost cap.
   */
  maxTokens?: number;
  lookups?: LookupTools;
}

export interface LlmResult {
  chatMessage?: string;
  /** Unvalidated actions; the caller validates against actionSchema. */
  actions: unknown[];
  /** Summed over every model call of the turn, lookup rounds included. */
  usage: Usage;
  /** The raw provider response that carried the turn, persisted to the diagnostic
   * log. Lookup rounds are not in it; the caller records those itself (it runs them). */
  raw: unknown;
}

export interface LlmProvider {
  complete(req: LlmRequest): Promise<LlmResult>;
  /** Stream the model's raw output text via `onTextDelta` as it generates, and
   * resolve with the final parsed result (same shape as complete()). Optional --
   * callers fall back to complete() when a provider doesn't implement it. Used to
   * show the assistant's reply live and cut perceived wait time. */
  completeStreaming?(
    req: LlmRequest,
    onTextDelta: (delta: string) => void,
  ): Promise<LlmResult>;
}

/** Streaming speech-to-text. Interim results drive the live indicator; the
 * final result is what gets sent to the LLM. */
export interface SttProvider {
  start(): void;
  stop(): void;
  onInterim(cb: (text: string) => void): void;
  onFinal(cb: (text: string) => void): void;
  onVad(cb: (speaking: boolean) => void): void;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  /** Cleaned page content when the provider returns it inline (Tavily/Exa). */
  content?: string;
}

export interface SearchProvider {
  search(query: string): Promise<SearchResult[]>;
  fetchContent(url: string): Promise<string>;
}
