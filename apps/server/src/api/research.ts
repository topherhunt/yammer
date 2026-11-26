// POST /api/research: the DIY research pipeline (plan.md sec 8).
//   search (Tavily) -> pick pages -> fetch content -> ONE summarization LLM call
//   that DIGESTS to a notebook note. Only the digested note leaves this handler --
//   raw page text is never returned or persisted (enforced here, not by prompt).
// All network goes through the injected SearchProvider + LlmProvider (mocked in tests).
// Every request, failed or not, writes one research_runs row: the queries, the
// result URLs, which pages were read (size only) and the note.

import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import type { SearchResult, Usage } from "@yammer/shared";
import type { ResearchTrace } from "../db/schema";
import { sha256 } from "./turn-log";
import type { RouteDeps } from "./routes";
import { requireUser } from "../auth/session";
import { debugLog } from "../debug";
import { llmModel } from "../llm-model";
import { buildResearchPrompt, renderResearchInput } from "./prompt";
import {
  MAX_RESEARCH_QUERIES,
  MAX_RESEARCH_QUERY_LENGTH,
  researchRequestSchema,
} from "./validation";

const MAX_PAGES = 3;

export async function handleResearch(
  c: Context,
  deps: RouteDeps,
): Promise<Response> {
  const user = requireUser(c);
  const body = (await c.req.json().catch(() => null)) as unknown;

  // Bounded fan-out: 1..MAX_RESEARCH_QUERIES queries, each 1..MAX length. This is
  // the real-dollar guardrail -- an unbounded array would fan out paid API calls.
  const parsed = researchRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: `queries must be 1-${MAX_RESEARCH_QUERIES} non-empty strings, each at most ${MAX_RESEARCH_QUERY_LENGTH} chars`,
        detail: parsed.error.issues,
      },
      400,
    );
  }
  const { queries, sessionId, turnId } = parsed.data;
  const trace: ResearchTrace = { results: [], pages: [], searchErrors: [] };
  const researchPrompt = buildResearchPrompt();
  const promptHash = sha256(researchPrompt);
  const model = llmModel();
  const logRun = async (
    end: { note: string; usage: Usage } | { error: string; usage?: Usage },
  ) => {
    const digested = "note" in end;
    await deps.repos.researchRuns.append(user.id, {
      id: randomUUID(),
      sessionId,
      turnId,
      createdAt: new Date().toISOString(),
      queries,
      trace,
      promptHash: trace.pages.some((p) => "chars" in p) ? promptHash : null,
      llmModel: trace.pages.some((p) => "chars" in p) ? model : null,
      note: digested ? end.note : null,
      usage: end.usage ?? null,
      error: digested ? null : end.error,
    });
  };
  const fail = async (status: 404 | 502, error: string, usage?: Usage) => {
    await logRun({ error, ...(usage ? { usage } : {}) });
    return c.json({ error }, status);
  };

  // Search each query; dedupe results by URL, preserving first-seen order. A search
  // provider rejection is surfaced as a 502 (mirrors handleTurn's LLM-failure path)
  // rather than falling through to an opaque 500 -- the client cannot digest results
  // it never received.
  const seen = new Set<string>();
  const collected: SearchResult[] = [];
  // Tolerant per query: one query's search failing (e.g. a transient Tavily 503)
  // must not sink the whole request when other queries succeed.
  for (const query of queries) {
    try {
      const results = await deps.search.search(query);
      for (const r of results) {
        if (!seen.has(r.url)) {
          seen.add(r.url);
          collected.push(r);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      debugLog("research", { stage: "search", query, error: message });
      trace.searchErrors.push({ query, error: message });
    }
  }
  trace.results = collected.map((r) => ({ title: r.title, url: r.url }));
  // Only a hard failure if EVERY search failed and nothing came back.
  if (collected.length === 0) {
    if (trace.searchErrors.length > 0) {
      return fail(502, `web search failed: ${trace.searchErrors[0]!.error}`);
    }
    return fail(404, "no search results found");
  }

  // Pick the top pages (heuristic top-K; the digest step below is the load-bearing
  // "never dump raw pages" guarantee).
  const picked = collected.slice(0, MAX_PAGES);
  if (picked.length === 0) {
    return fail(404, "no search results found");
  }

  // Fetch full content (inline from Tavily/Exa when present, else a fetch call). A
  // fetch rejection is likewise a 502, not a swallowed/opaque failure.
  // Tolerant per page: a page that blocks scrapers, times out, or returns no
  // content (e.g. researchgate) is SKIPPED, not fatal -- we digest whatever we got.
  const pages: { title: string; url: string; content: string }[] = [];
  for (const r of picked) {
    try {
      const content = r.content ?? (await deps.search.fetchContent(r.url));
      if (content && content.trim()) {
        pages.push({ title: r.title, url: r.url, content });
        trace.pages.push({ url: r.url, chars: content.length });
      } else {
        trace.pages.push({ url: r.url, error: "empty content" });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      debugLog("research", { stage: "fetch", url: r.url, error: message });
      trace.pages.push({ url: r.url, error: message });
    }
  }
  if (pages.length === 0) {
    return fail(502, "no page content could be fetched from the search results");
  }

  // One summarization call that digests the pages into a single note. A provider
  // failure here is a 502 too (nothing usable to return).
  await deps.repos.promptTexts.ensure(promptHash, researchPrompt);
  let llmResult;
  try {
    llmResult = await deps.llm.complete({
      system: researchPrompt,
      messages: [
        { role: "user", content: renderResearchInput(queries, pages) },
      ],
      model,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    debugLog("research", { stage: "digest", error: message });
    return fail(502, `research digest failed: ${message}`);
  }

  const usage: Usage = {
    sttSeconds: 0,
    inputTokens: llmResult.usage.inputTokens,
    cachedInputTokens: llmResult.usage.cachedInputTokens,
    outputTokens: llmResult.usage.outputTokens,
  };

  // An empty/whitespace digest means the model returned nothing usable: surface it
  // as an explicit 502 (a bad upstream response), not an opaque thrown 500.
  const note = (llmResult.chatMessage ?? "").trim();
  if (!note) {
    return fail(502, "research digest returned an empty note", usage);
  }
  // Log the successful result so the debug file is complete (the digested note is
  // otherwise only visible in the chat sidebar).
  debugLog("research", {
    stage: "done",
    queries,
    pages: pages.length,
    note,
  });

  await logRun({ note, usage });

  // Return only the digested note + source references. Never the raw page text.
  return c.json({
    note,
    sources: picked.map((r) => ({ title: r.title, url: r.url })),
    usage,
  });
}
