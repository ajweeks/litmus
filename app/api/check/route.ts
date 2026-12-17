import * as db from "@/lib/db";
import { isId, jsonBody, jsonError, parseSettings } from "@/lib/api";
import {
  checkContext,
  createChunker,
  createPipeline,
  focusQuestion,
  questionAskedAt,
  quoteKey,
  semaphore,
  summarizeMessage,
  triageConfig,
  userQuestions,
  verifyClaim,
} from "@/lib/factcheck";
import { answerSources } from "@/lib/links";
import { llmFromRequest } from "@/lib/llm";
import { isMainModel } from "@/lib/models";
import { ndjsonResponse } from "@/lib/ndjson";
import { beginChatWork, parseChat } from "@/lib/session";
import { hasAccess, unauthorized } from "@/lib/access";
import { runStoppable } from "@/lib/stop";
import { contributorOf, effectiveSettings } from "@/lib/contribute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Retry fact-checking one answer: re-verify its claims whose check failed and, if extraction
 * failed, extract again. Streams the same NDJSON events as /api/chat (claim, extracting,
 * summary, error, key_status, end).
 *
 * Body: `{ chat, messages, messageId, reextract?, settings }`.
 */
export async function POST(req: Request) {
  if (!hasAccess(req)) return unauthorized();
  const body = await jsonBody(req);
  if (body instanceof Response) return body;
  const parsed = parseSettings(body.settings, { needMain: false });
  if (!parsed) return jsonError("Invalid settings.");
  const settings = effectiveSettings(parsed);
  const contributor = contributorOf(req, settings);
  const payload = parseChat(body);
  const target = payload && isId(body.messageId) ? payload.messages.find((m) => m.id === body.messageId && m.role === "assistant") : null;
  if (!payload || !target) return jsonError("Invalid chat.");

  const llm = llmFromRequest(req);
  const missing = llm.missingKey(settings.checkerModel);
  if (missing) return jsonError(missing, 401);
  const held = beginChatWork(req, payload);
  if (held instanceof Response) return held;

  const chatId = payload.chat.id;
  const messageId = target.id;
  // An import never overwrites a live message owned by a different chat.
  if (db.getMessage(messageId, chatId)?.role !== "assistant") {
    held.release();
    return jsonError("Invalid chat.");
  }
  const text = target.content;
  // What the user had asked by the time of this answer (their own messages, not correction requests).
  const asked = payload.messages.filter((m) => m.createdAt <= target.createdAt);
  const questions = userQuestions(asked);
  const askedAt = questionAskedAt(asked);
  const question = questions[questions.length - 1] ?? "";
  // The pages the answer relied on, as the chat recorded them, plus any it links to.
  const sources = answerSources({ cited: target.cited, content: text });

  return ndjsonResponse(
    ({ send, reportOnce }) => runStoppable(chatId, async () => {
      const report = (message: string) => reportOnce(message, messageId);
      llm.onKeyStatus = (s) => send({ type: "key_status", ...s });

      // Only this chat's claims for this answer: the chat id in the request is what grants access to them.
      const existing = db.listClaims({ chatId, messageId });
      const failed = existing.filter((c) => c.status === "error");
      const work: Promise<unknown>[] = [];
      const focus = focusQuestion({ llm, model: settings.checkerModel, messageId, questions });

      // Claims whose own check failed: verify them again.
      const context = checkContext({ question, focus: await focus, excerpt: text.slice(0, 4000), askedAt });
      const verificationLimit = semaphore(4);
      for (const c of failed) {
        work.push(
          verificationLimit(async () => {
            send({ type: "claim", claim: { ...c, status: "verifying", error: null } });
            const done = await verifyClaim({ llm, model: settings.checkerModel, claim: c, context, force: true, answerSources: sources });
            send({ type: "claim", claim: done });
            if (done.status === "error" && done.error) report(`Couldn't check a claim. ${done.error}`);
          }),
        );
      }

      // Extraction failed for some passages: run it over the whole answer, skipping what's already found.
      if (body.reextract === true) {
        const pipeline = createPipeline({
          llm,
          verificationLimit,
          model: settings.checkerModel,
          strictness: settings.strictness,
          triage: triageConfig(llm, settings),
          chatId,
          messageId,
          // The browser's copy of the chat says which model answered: keep it only if it names a real one.
          answerModel: target.model && isMainModel(target.model) ? target.model : null,
          answerSources: () => sources,
          contributor,
          userQuestion: question,
          askedAt,
          userFocus: focus,
          emit: (claim) => send({ type: "claim", claim }),
          onExtracting: (active) => send({ type: "extracting", messageId, active }),
          onError: report,
          skipQuotes: new Set(existing.map((c) => quoteKey(c.quote))),
        });
        const chunker = createChunker();
        for (let r = chunker.next(text); r; r = chunker.next(text)) pipeline.addPassage(text.slice(...r), r[0], text);
        const rest = chunker.rest(text);
        if (rest) pipeline.addPassage(text.slice(...rest), rest[0], text);
        work.push(pipeline.finish());
      }

      await Promise.all(work);
      await summarizeMessage({ llm, model: settings.checkerModel, chatId, messageId, minImportance: settings.minImportance });
      const done = db.getMessage(messageId, chatId);
      if (done) send({ type: "summary", message: done });
    }),
    held.release,
  );
}
