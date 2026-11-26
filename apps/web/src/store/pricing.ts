import type { Usage } from "@yammer/shared";

// Spend-meter math. The per-document total is SUM(usage) over the document's
// turns: STT audio-seconds x rate + inference tokens x per-model rate (input,
// cached-input, and output priced separately). Pure and unit-tested.
//
// Rates reflect the defaults from plan.md: gpt-realtime-whisper STT at
// $0.017/min, and Claude Haiku 5.5 at $0.10/1M input, $0.50/1M output, with
// cache reads at $0.01/1M (cache writes bill 1.25x but count as plain input
// here). ASSUMPTION: cachedInputTokens is a subset of inputTokens (the shared
// Usage convention), so billed full-price input is (inputTokens -
// cachedInputTokens) and cached tokens count once toward the token display.

export const RATES = {
  sttPerSecond: 0.017 / 60,
  inputPerToken: 0.1 / 1_000_000,
  cachedInputPerToken: 0.01 / 1_000_000,
  outputPerToken: 0.5 / 1_000_000,
} as const;

export function usageCost(u: Usage): number {
  const billedInput = Math.max(0, u.inputTokens - u.cachedInputTokens);
  return (
    u.sttSeconds * RATES.sttPerSecond +
    billedInput * RATES.inputPerToken +
    u.cachedInputTokens * RATES.cachedInputPerToken +
    u.outputTokens * RATES.outputPerToken
  );
}

/** Total inference tokens shown in the meter (cached is a subset of input, so
 * it is not double-counted). STT seconds are not tokens and are excluded. */
export function usageTokens(u: Usage): number {
  return u.inputTokens + u.outputTokens;
}

export function totalCost(usages: Usage[]): number {
  return usages.reduce((sum, u) => sum + usageCost(u), 0);
}

export function totalTokens(usages: Usage[]): number {
  return usages.reduce((sum, u) => sum + usageTokens(u), 0);
}

export function formatTokens(tokens: number): string {
  return tokens.toLocaleString("en-US");
}

export function formatUsd(dollars: number): string {
  // Small totals need more precision than cents to be meaningful.
  const decimals = dollars > 0 && dollars < 1 ? 4 : 2;
  return `$${dollars.toFixed(decimals)}`;
}
