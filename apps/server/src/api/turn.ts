// POST /api/turn: a THIN RELAY to the LLM.
//   build the system + user prompt from (context, transcript) -> call the injected
//   LlmProvider, running any read-only lookups it asks for (lookups.ts) -> return the
//   RAW envelope { chatMessage, actions (UNvalidated), usage, raw }. The client owns
//   the reducer + version persistence (client-authoritative architecture), so nothing
//   here runs applyTurn or appends a Version.
// The only write is the turn log row (turn-log.ts), for successes and failures alike.

import type { Context } from "hono";
import type { Clock, LlmRequest, LookupTools, Usage } from "@yammer/shared";
import type { RouteDeps } from "./routes";
import { requireUser } from "../auth/session";
import { buildSystemPrompt, renderUserMessage } from "./prompt";
import { turnRequestSchema } from "./validation";
import { debugLog } from "../debug";
import { reportError } from "../alerts";
import { llmModel } from "../llm-model";
import type { LookupCall } from "../db/schema";
import { LOOKUP_TOOLS, type LookupDeps, MAX_LOOKUPS, lookupStatus, runLookup } from "./lookups";
import { type PendingTurnLog, prepareTurnLog, writeTurnLog } from "./turn-log";
import { dailySpend, overCap, SPEND_CAP_MESSAGE } from "../spend";

/** The turn's lookups, dated by the user's `clock`, each run appended to `calls` for
 * the turn log. `onRun` fires before each one runs. */
function recordingLookups(
  deps: LookupDeps,
  userId: string,
  clock: Clock,
  calls: LookupCall[],
  onRun: (name: string, input: unknown) => void,
): LookupTools {
  return {
    tools: LOOKUP_TOOLS,
    maxCalls: MAX_LOOKUPS,
    async run(name, input) {
      onRun(name, input);
      const result = await runLookup(deps, userId, name, input, clock);
      calls.push({ name, input, result });
      return result;
    },
  };
}

function combineUsage(sttSeconds: number, llmUsage: Usage): Usage {
  return {
    sttSeconds,
    inputTokens: llmUsage.inputTokens,
    cachedInputTokens: llmUsage.cachedInputTokens,
    outputTokens: llmUsage.outputTokens,
  };
}

export async function handleTurn(
  c: Context,
  deps: RouteDeps,
): Promise<Response> {
  const user = requireUser(c);
  const raw = await c.req.json().catch(() => null);

  // Validate transcript + the full SituationalContext up front. Without this a
  // malformed context (e.g. `{}`) 500s in renderUserMessage, which dereferences
  // context.recentChat.length unconditionally. A bad body is a clean 400 instead.
  const parsedBody = turnRequestSchema.safeParse(raw);
  if (!parsedBody.success) {
    return c.json(
      {
        error: "transcript (string), context (SituationalContext) and the turn-log ids are required",
        detail: parsedBody.error.issues,
      },
      400,
    );
  }

  if (overCap(await dailySpend(deps.repos, user.id))) {
    return c.json({ error: SPEND_CAP_MESSAGE }, 429);
  }

  const req = parsedBody.data;
  const { transcript, context } = req;
  const sttSeconds = req.sttSeconds ?? 0;
  const model = llmModel();
  // Set YAMMER_TURN_DEBUG=1 to log each turn's transcript, LLM latency, and the raw
  // model response -- the ground truth for diagnosing an "invalid LLM response".
  const debug = !!process.env.YAMMER_TURN_DEBUG;
  const system = buildSystemPrompt();
  const userMessage = renderUserMessage(context, transcript);
  const llmReq: LlmRequest = {
    system,
    messages: [{ role: "user", content: userMessage }],
    model,
  };
  const log = await prepareTurnLog(deps.repos, user.id, req, system, userMessage, model);
  const lookups: LookupCall[] = [];

  // Streamed turn: the client asks for it via Accept: text/event-stream. Relay the
  // model's output as it generates -- chat-message text live, then a final `done`
  // with the full validated result the client applies. Falls through to the plain
  // JSON path when the client doesn't ask or the provider can't stream.
  if (
    (c.req.header("accept") ?? "").includes("text/event-stream") &&
    typeof deps.llm.completeStreaming === "function"
  ) {
    return streamTurn(deps, user, context.clock, llmReq, log, lookups, sttSeconds, debug);
  }

  // Relay the turn to the model. A provider failure is surfaced (never swallowed)
  // as a 502 -- the client cannot apply a turn it never received.
  let llmResult;
  const startedAt = Date.now();
  try {
    llmResult = await deps.llm.complete({
      ...llmReq,
      lookups: recordingLookups(deps, user.id, context.clock, lookups, () => {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (debug) {
      debugLog("turn", { transcript, ms: Date.now() - startedAt, lookups, error: message });
    }
    void reportError("LLM request failed", err);
    await writeTurnLog(deps.repos, user.id, log, { ok: false, error: message, lookups });
    return c.json({ error: `LLM request failed: ${message}` }, 502);
  }
  if (debug) {
    debugLog("turn", {
      transcript,
      ms: Date.now() - startedAt,
      lookups,
      actions: llmResult.actions,
      chatMessage: llmResult.chatMessage ?? null,
      raw: llmResult.raw,
    });
  }

  const usage = combineUsage(sttSeconds, llmResult.usage);
  await writeTurnLog(deps.repos, user.id, log, {
    ok: true,
    chatMessage: llmResult.chatMessage ?? null,
    actions: llmResult.actions,
    raw: llmResult.raw,
    usage,
    lookups,
  });

  return c.json({
    chatMessage: llmResult.chatMessage ?? null,
    actions: llmResult.actions,
    usage,
    raw: llmResult.raw,
  });
}

/** Stream a turn as SSE: a `data: {type:"status", text}` event as each lookup starts,
 * `data: {type:"chat", text}` events with the assistant's message so far, then a
 * final `data: {type:"done", chatMessage, actions, usage, raw}` the client applies
 * (or `{type:"error", message}`). */
function streamTurn(
  deps: RouteDeps,
  user: { id: string },
  clock: Clock,
  llmReq: LlmRequest,
  log: PendingTurnLog,
  lookups: LookupCall[],
  sttSeconds: number,
  debug: boolean,
): Response {
  const enc = new TextEncoder();
  const startedAt = Date.now();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj: unknown) =>
        controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      let acc = "";
      try {
        let llmResult;
        try {
          let lastChat = "";
          let emittedActions = 0;
          const streamReq: LlmRequest = {
            ...llmReq,
            lookups: recordingLookups(deps, user.id, clock, lookups, (name, input) =>
              send({ type: "status", text: lookupStatus(name, input) }),
            ),
          };
          llmResult = await deps.llm.completeStreaming!(streamReq, (delta) => {
            acc += delta;
            const chat = partialChatMessage(acc);
            // Only emit when the visible message text actually grew.
            if (chat !== lastChat) {
              lastChat = chat;
              send({ type: "chat", text: chat });
            }
            // Emit each action the moment its JSON object is complete, so the client
            // can apply it while the rest still generates.
            const actions = parseCompleteActions(acc);
            for (let k = emittedActions; k < actions.length; k++) {
              send({ type: "action", action: actions[k] });
            }
            emittedActions = actions.length;
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (debug) {
            debugLog("turn", { transcript: log.transcript, ms: Date.now() - startedAt, lookups, error: message });
          }
          void reportError("LLM request failed", err);
          await writeTurnLog(deps.repos, user.id, log, {
            ok: false,
            error: message,
            lookups,
            ...(acc ? { partialStream: acc } : {}),
          });
          send({ type: "error", message });
          return;
        }
        if (debug) {
          debugLog("turn", {
            transcript: log.transcript,
            ms: Date.now() - startedAt,
            streamed: true,
            lookups,
            actions: llmResult.actions,
            chatMessage: llmResult.chatMessage ?? null,
            raw: llmResult.raw,
          });
        }
        const usage = combineUsage(sttSeconds, llmResult.usage);
        await writeTurnLog(deps.repos, user.id, log, {
          ok: true,
          chatMessage: llmResult.chatMessage ?? null,
          actions: llmResult.actions,
          raw: llmResult.raw,
          usage,
          lookups,
        });
        send({
          type: "done",
          chatMessage: llmResult.chatMessage ?? null,
          actions: llmResult.actions,
          usage,
          raw: llmResult.raw,
        });
      } catch (err) {
        // A turn-log write failure: the client must not apply a turn that was not logged.
        void reportError("Streamed turn failed", err);
        send({ type: "error", message: err instanceof Error ? err.message : String(err) });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

/** Extract the `chatMessage` string value (partial or complete) from the model's
 * partially-streamed JSON envelope, so we can show the reply as it types. Returns
 * "" until the string value begins. Handles JSON escapes; ignores a null value. */
export function partialChatMessage(text: string): string {
  const key = '"chatMessage"';
  const k = text.indexOf(key);
  if (k < 0) return "";
  let i = k + key.length;
  while (i < text.length && (text[i] === " " || text[i] === ":" || text[i] === "\n" || text[i] === "\t" || text[i] === "\r")) {
    i++;
  }
  if (text[i] !== '"') return ""; // null, or the value hasn't started
  i++;
  let out = "";
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      const n = text[i + 1];
      if (n === undefined) break; // escape split across chunks -- wait for more
      out += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
      i++;
      continue;
    }
    if (ch === '"') break; // closing quote -- message complete
    out += ch;
  }
  return out;
}

/** Extract every COMPLETE action object from the model's partially-streamed JSON
 * `actions` array. Stops at the first still-incomplete object, so a half-written
 * action is never returned. String-aware brace matching (braces inside strings are
 * ignored). Malformed-but-balanced objects that fail JSON.parse stop the scan. */
export function parseCompleteActions(text: string): unknown[] {
  const k = text.indexOf('"actions"');
  if (k < 0) return [];
  let i = text.indexOf("[", k);
  if (i < 0) return [];
  i++; // past the '['
  const out: unknown[] = [];
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i]!)) i++;
    if (i >= text.length || text[i] === "]") break;
    if (text[i] !== "{") break; // not an object -- malformed; stop
    let depth = 0;
    let inStr = false;
    let esc = false;
    let complete = false;
    let j = i;
    for (; j < text.length; j++) {
      const ch = text[j]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          complete = true;
          break;
        }
      }
    }
    if (!complete) break; // this object is still streaming
    try {
      out.push(JSON.parse(text.slice(i, j + 1)));
    } catch {
      break;
    }
    i = j + 1;
  }
  return out;
}
