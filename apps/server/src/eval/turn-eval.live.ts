// Gated live-API turn eval: exercises the REAL LLM on the golden cases in
// cases.ts. This file is named *.live.ts (NOT *.test.ts) so neither `pnpm test`
// nor the root suite nor CI ever discovers it -- it runs ONLY via the dedicated
// `pnpm --filter @yammer/server eval:live` config. It is additionally guarded at
// runtime: it SKIPS (never fails, never spends) unless BOTH YAMMER_LIVE=1 and the
// API key for the eval model's vendor are set.
//
// Cost is hard-capped: a conservative projection is checked BEFORE every network
// call and the actual usage is metered after, both against YAMMER_LIVE_BUDGET_USD
// (default $0.50). The first breach aborts the remaining cases. Every run appends
// a summary line to <repoRoot>/test-costs.jsonl and prints a cost report.

import { afterAll, beforeAll, describe, it } from "vitest";

import { createLlmProviderForModel, isAnthropicModel } from "@yammer/providers";
import { parseLlmResponse } from "@yammer/core";
import type { LlmProvider } from "@yammer/shared";

import { buildSystemPrompt, renderUserMessage } from "../api/prompt";
import { LOOKUP_TOOLS, MAX_LOOKUPS, renderDocumentList, runLookup } from "../api/lookups";
import { FakeSearch, createTestDb, seedUser } from "../test-support";
import { cases, contextForCase, libraryForCase, type TurnResult } from "./cases";
import {
  CostAccountant,
  DEFAULT_MODEL,
  costOf,
  defaultLedgerPath,
  parseBudgetUsd,
} from "./cost";

const model = process.env.LLM_EVAL_MODEL ?? DEFAULT_MODEL;
const keyVar = isAnthropicModel(model) ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
const live = process.env.YAMMER_LIVE === "1" && !!process.env[keyVar];

if (!live) {
  const why =
    process.env.YAMMER_LIVE !== "1"
      ? "YAMMER_LIVE is not \"1\""
      : `${keyVar} is not set (needed for ${model})`;
  // One clear line so an operator running eval:live sees exactly why nothing spent.
  console.log(`[live-eval] SKIPPED -- ${why}. No API calls made, no spend.`);
}

// NOTE: the budget cap is parsed INSIDE the live branch (see beforeAll below), never
// at module scope, so a bad YAMMER_LIVE_BUDGET_USD can't crash the free skip path.

// Conservative pre-call token ceilings: ~3 chars/token (English averages ~4, so
// this over-counts input tokens) and a generous output ceiling for a structured
// turn. Over-estimating means the cap projection errs on the side of aborting.
const CONSERVATIVE_CHARS_PER_TOKEN = 3;
const CONSERVATIVE_OUTPUT_TOKENS = 600;
// Each lookup result joins every later round's input. The fixtures in cases.ts keep
// results under this many characters; the harness fails a case whose result is longer.
const MAX_LOOKUP_RESULT_CHARS = 3_000;

const suite = live ? describe : describe.skip;

suite("live LLM turn eval on the golden instruction cases", () => {
  let accountant: CostAccountant;
  let budgetUsd: number;
  let provider: LlmProvider;
  let aborted = false;
  const latenciesMs: number[] = [];

  beforeAll(() => {
    // Only reached when the suite actually runs (live === true), so the key is
    // present. Parsing the budget HERE (not at module scope) keeps the describe.skip
    // path free and crash-proof even when YAMMER_LIVE_BUDGET_USD is malformed.
    budgetUsd = parseBudgetUsd(process.env.YAMMER_LIVE_BUDGET_USD);
    accountant = new CostAccountant(budgetUsd);
    provider = createLlmProviderForModel(model, {
      openai: process.env.OPENAI_API_KEY,
      anthropic: process.env.ANTHROPIC_API_KEY,
    });
  });

  for (const c of cases) {
    it(c.name, async () => {
      if (aborted) {
        throw new Error("live eval aborted on an earlier case (budget cap reached)");
      }

      const context = contextForCase(c);
      const system = buildSystemPrompt();
      const userMessage = renderUserMessage(context, c.transcript);

      // Project this case conservatively and refuse to run it if it could breach the
      // cap. A breach aborts the whole run, not just this case. Each lookup is one
      // more request resending the whole prompt, so assume every lookup gets used.
      const rounds = MAX_LOOKUPS + 1;
      const estInputTokens = Math.ceil(
        (system.length + userMessage.length) / CONSERVATIVE_CHARS_PER_TOKEN,
      );
      const resultTokens = Math.ceil(MAX_LOOKUP_RESULT_CHARS / CONSERVATIVE_CHARS_PER_TOKEN);
      const projected = costOf(
        {
          sttSeconds: 0,
          // Round i resends the prompt plus the i results before it.
          inputTokens: estInputTokens * rounds + (resultTokens * rounds * (rounds - 1)) / 2,
          cachedInputTokens: 0,
          outputTokens: CONSERVATIVE_OUTPUT_TOKENS * rounds,
        },
        model,
      );
      try {
        accountant.assertWithin(projected);
      } catch (err) {
        aborted = true;
        throw err;
      }

      // Offer the lookups on every case, as /api/turn does, so a case also catches a
      // model that reaches for them when it shouldn't. The web ones run for real
      // against an in-memory library seeded from the case.
      const { repos } = createTestDb();
      const user = await seedUser(repos);
      for (const p of c.web?.library ?? []) {
        await repos.webPages.save(user.id, { url: p.url, title: p.title, content: p.content, fetchedAt: p.readAt });
        await repos.webPages.markRead(user.id, p.url, p.readAt);
      }
      const search = new FakeSearch(c.web?.results ?? [], c.web?.pages ?? {});
      const lookupsCalled: string[] = [];
      const startedAt = Date.now();
      const result = await provider.complete({
        lookups: {
          tools: LOOKUP_TOOLS,
          maxCalls: MAX_LOOKUPS,
          run: async (name, input) => {
            lookupsCalled.push(name);
            const out =
              name === "list_documents"
                ? renderDocumentList(libraryForCase(c), context.clock)
                : await runLookup({ repos, search }, user.id, name, input, context.clock);
            if (out.length > MAX_LOOKUP_RESULT_CHARS) {
              throw new Error(`lookup ${name} returned ${out.length} chars, over the ${MAX_LOOKUP_RESULT_CHARS} the cost projection allows`);
            }
            return out;
          },
        },
        system,
        model,
        messages: [{ role: "user", content: userMessage }],
        // Enforce the SAME conservative output ceiling used in the projection above,
        // so actual output cannot exceed what was budgeted -- a single case can no
        // longer run to the model default max and overshoot the hard cap.
        maxTokens: CONSERVATIVE_OUTPUT_TOKENS,
      });
      latenciesMs.push(Date.now() - startedAt);

      // Meter the ACTUAL spend against the cap (throws if it somehow breaches).
      try {
        accountant.add(result.usage, model);
      } catch (err) {
        aborted = true;
        throw err;
      }

      // Validate the envelope loudly -- an unparseable turn is a hard failure.
      const parsed = parseLlmResponse({
        chatMessage: result.chatMessage,
        actions: result.actions,
      });
      if (!parsed.ok) {
        throw new Error(
          `model returned an unparseable turn envelope for "${c.name}": ${parsed.error}; actions were ${JSON.stringify(result.actions)}`,
        );
      }

      const turn: TurnResult = {
        chatMessage: parsed.response.chatMessage ?? null,
        actions: parsed.response.actions,
        lookups: lookupsCalled,
      };
      c.assert(turn);
    });
  }

  afterAll(() => {
    // The skip path never constructs the accountant; guard so it never touches it.
    if (!live) return;
    const total = accountant.total();
    const count = accountant.count();
    const avg = count > 0 ? total / count : 0;
    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const medianMs = sorted.length ? sorted[Math.floor(sorted.length / 2)]! : 0;
    const meanMs = sorted.length ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length) : 0;

    accountant.appendLedger(defaultLedgerPath(), {
      timestamp: new Date().toISOString(),
      tier: "live-turn-eval",
      model,
      cases: count,
      totalUsd: total,
      avgUsdPerCase: avg,
      capUsd: budgetUsd,
      medianMs,
      meanMs,
    });

    console.log(
      `[live-eval] model=${model} cases=${count} ` +
        `total=$${total.toFixed(6)} avg=$${avg.toFixed(6)}/case ` +
        `cap=$${budgetUsd.toFixed(2)} latency median=${medianMs}ms mean=${meanMs}ms`,
    );
  });
});
