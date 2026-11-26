import type { LlmProvider } from "@yammer/shared";

import { createAnthropicLlmProvider, isAnthropicModel } from "./anthropic-llm";
import { createLlmProvider } from "./openai-llm";

/** Build the provider that serves `model` (claude-* -> Anthropic, else OpenAI),
 * throwing if that vendor's key is missing. */
export function createLlmProviderForModel(
  model: string,
  keys: { openai: string | undefined; anthropic: string | undefined },
): LlmProvider {
  const [vendor, apiKey] = isAnthropicModel(model)
    ? ["ANTHROPIC_API_KEY", keys.anthropic]
    : ["OPENAI_API_KEY", keys.openai];
  if (!apiKey) throw new Error(`${vendor} is required for LLM model "${model}"`);
  return isAnthropicModel(model)
    ? createAnthropicLlmProvider({ apiKey, model })
    : createLlmProvider({ apiKey, model });
}
