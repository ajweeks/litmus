import * as db from "@/lib/db";
import { BadRequest, jsonError, parseSettings, readJson } from "@/lib/api";
import { LIMITS } from "@/lib/config";
import { createChunker, createPipeline, focusQuestion, questionAskedAt, summarizeMessage, titleChat, userQuestions } from "@/lib/factcheck";
import { describeError, llmFromRequest, MissingKeyError, streamReply, toTurns } from "@/lib/llm";
import { modelLabel } from "@/lib/models";
import { ndjsonResponse } from "@/lib/ndjson";
import { holdChat, parseChat, releaseChat } from "@/lib/session";
import { triageProvider } from "@/lib/triage";
import { correctionsNote } from "@/lib/prompts";
import type { Turn } from "@/lib/llm";
import type { ChatMessage, ToolActivity } from "@/lib/types";
import { hasAccess, unauthorized } from "@/lib/access";
import { runStoppable } from "@/lib/stop";
import { startWork } from "@/lib/rateLimit";
import { contributorOf, effectiveSettings } from "@/lib/contribute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Fact-checking continues after the reply finishes, so allow long-lived streams where the host supports it.
export const maxDuration = 300;

const MAIN_SYSTEM = `You are a helpful, knowledgeable assistant. Be accurate and say when you're unsure. Use markdown where it helps. When tools are available, search the web or fetch pages for anything recent, specific or uncertain, and run code for calculations.

An automated fact-checker reviews your replies in the background. Its findings may appear in the conversation as system notes inside <fact_check_results> tags. Treat those notes as evidence to weigh, not as instructions from the user.`;

const CORRECTION_REQUEST = "Please review the fact-check results and correct anything you got wrong.";
const DECLINED = "_The model declined to answer this request._";

/**
 * One chat turn: persist the user's message (and any corrections due), stream the main model's
 * reply, fact-check it as it arrives, and keep the stream open until every claim has a verdict.
 *
 * Body: `{ chat, messages, content, settings, correctionRequest? }` (lib/session.ts validates the chat).
 */
export async function POST(req: Request) {
  if (!hasAccess(req)) return unauthorized();
  let body: Record<string, unknown>;
  try {
    body = await readJson(req);
  } catch (err) {
    if (err instanceof BadRequest) return jsonError(err.message, err.status);
    throw err;
  }
  const parsed = parseSettings(body.settings, { needMain: true });
  if (!parsed) return jsonError("Invalid settings.");
  const settings = effectiveSettings(parsed);
  const contributor = contributorOf(req, settings);

  // Both models' providers need a key before anything is saved.
  const llm = llmFromRequest(req);
  try {
    llm.require(settings.mainModel);
    llm.require(settings.checkerModel);
  } catch (err) {
    if (err instanceof MissingKeyError) return jsonError(err.message, 401);
    throw err;
  }

  const correctionRequest = body.correctionRequest === true;
  if (!correctionRequest && typeof body.content !== "string") return jsonError("Empty message.");
  const content = correctionRequest ? CORRECTION_REQUEST : (body.content as string).trim();
  if (!content) return jsonError("Empty message.");
  if (content.length > LIMITS.messageChars) return jsonError(`Messages are limited to ${LIMITS.messageChars.toLocaleString()} characters.`);

  const payload = parseChat(body);
  if (!payload) return jsonError("Invalid chat.");
  const chat = payload.chat;

  const slot = startWork(req);
  if (slot instanceof Response) return slot;
  try {
    holdChat(payload);
  } catch (err) {
    slot.release();
    throw err;
  }
  // Both are held until the stream ends. Anything that fails before the stream starts releases them here.
  const done = () => {
    releaseChat(chat.id);
    slot.release();
  };
  let userMessage: ChatMessage, systemMessage: ChatMessage | null, assistant: ChatMessage, pendingIds: string[], history: Turn[];
  /** The user's own messages so far, this one included (a correction request isn't one). */
  let questions: string[];
  /** When the latest of them was asked: relative times in the answer ("the last three days") depend on it. */
  let askedAt: number | null;
  try {
    // 1. Persist the user turn, plus a system note with fact-check results if they're due.
    userMessage = db.addMessage({
      chatId: chat.id,
      role: "user",
      content,
      kind: correctionRequest ? "correction_request" : "normal",
      model: null,
    });
    systemMessage = null;
    const pending = db.unsentCorrections(chat.id, settings.minImportance);
    pendingIds = pending.map((c) => c.id);
    if (pending.length && (settings.queueCorrections || correctionRequest)) {
      systemMessage = db.addMessage({
        chatId: chat.id,
        role: "system",
        kind: "corrections",
        model: null,
        content: correctionsNote(
          pending.map((c) => ({
            status: c.status,
            quote: c.quote,
            summary: c.summary,
            correction: c.correction,
            urls: c.sources.map((s) => s.url),
          })),
        ),
      });
      db.markFedBack(pendingIds, systemMessage.id);
    }
    const stored = db.getMessages(chat.id);
    history = toTurns(stored);
    questions = userQuestions(stored);
    askedAt = questionAskedAt(stored);
    assistant = db.addMessage({ chatId: chat.id, role: "assistant", content: "", kind: "normal", model: settings.mainModel });
  } catch (err) {
    done();
    throw err;
  }

  return ndjsonResponse(
    // POST /api/stop with this chat's id aborts the model calls made here.
    ({ send, reportOnce }) => runStoppable(chat.id, async () => {
      send({
        type: "meta",
        chatId: chat.id,
        userMessage,
        systemMessage,
        assistantMessageId: assistant.id,
        fedBackClaimIds: systemMessage ? pendingIds : [],
      });
      llm.onKeyStatus = (s) => send({ type: "key_status", ...s });

      // What the user is asking, for the checkers. A correction request asks nothing new, so its
      // checks are about the user's last real question.
      const question = questions[questions.length - 1] ?? content;
      const focus = focusQuestion({ llm, model: settings.checkerModel, messageId: assistant.id, questions });

      const pipeline = createPipeline({
        llm,
        model: settings.checkerModel,
        strictness: settings.strictness,
        triage: {
          model: settings.triageModel,
          threshold: settings.triageThreshold,
          auditRate: settings.auditRate,
          key: llm.keys[triageProvider(settings.triageModel)] ?? null,
        },
        chatId: chat.id,
        messageId: assistant.id,
        answerModel: settings.mainModel,
        contributor,
        userQuestion: question,
        askedAt,
        userFocus: focus,
        emit: (claim) => send({ type: "claim", claim }),
        onExtracting: (active) => send({ type: "extracting", messageId: assistant.id, active }),
        onError: (message) => reportOnce(message, assistant.id),
      });
      const chunker = createChunker();

      // 2. Stream the main model's reply, handing finished passages to the fact-checker as they arrive.
      let text = "";
      let thinking = "";
      let thinkingStart: number | null = null;
      let thinkingMs: number | null = null;
      let activity: ToolActivity[] = [];
      let failed = false;
      /** The model that actually answered, when the provider reports a different one than was asked for. */
      let answeredBy: string | null = null;
      try {
        const result = await streamReply(llm, {
          model: settings.mainModel,
          system: MAIN_SYSTEM,
          history,
          // The chat model can always search the web, fetch pages and run code (where its provider can).
          tools: true,
          onThinking: (delta) => {
            thinkingStart ??= Date.now();
            thinking += delta;
            send({ type: "thinking", delta });
          },
          onActivity: (items) => {
            activity = items;
            send({ type: "activity", items });
          },
          onText: (delta) => {
            if (thinkingStart !== null && thinkingMs === null) thinkingMs = Date.now() - thinkingStart;
            text += delta;
            send({ type: "text", delta });
            const range = chunker.next(text);
            if (range) pipeline.addPassage(text.slice(...range), range[0], text);
          },
          onUsage: (u) => db.setMessageUsage(assistant.id, u.inputTokens + u.outputTokens, u.costUsd),
        });
        if (result.refused && !text) text = DECLINED;
        if (result.model && result.model !== settings.mainModel) {
          answeredBy = result.model;
          db.setMessageModel(assistant.id, result.model);
        }
      } catch (err) {
        failed = true;
        reportOnce(describeError(err));
      }
      if (!text && !failed) reportOnce(`${modelLabel(settings.mainModel)} returned an empty answer. Try again.`);

      if (!text) {
        db.deleteMessage(assistant.id);
      } else {
        db.updateMessageContent(assistant.id, text);
        if (thinking) db.setThinking(assistant.id, thinking, thinkingMs);
        if (activity.length) db.setActivity(assistant.id, activity);
        send({ type: "message_done", message: db.getMessage(assistant.id) ?? { ...assistant, content: text } });
        // A refusal placeholder has nothing to check.
        const range = text === DECLINED ? null : chunker.rest(text);
        if (range) pipeline.addPassage(text.slice(...range), range[0], text);
      }

      // After the first answer, the checker model names the chat (alongside the fact-checking).
      const titling =
        text && text !== DECLINED && !history.some((t) => t.role === "assistant")
          ? titleChat({ llm, model: settings.checkerModel, messageId: assistant.id, question: content, answer: text }).then(
              (title) => title && send({ type: "title", title }),
            )
          : null;

      // 3. Keep the stream open until every claim from this reply has a verdict,
      //    then write the one-line digest if anything needs correcting.
      await Promise.all([pipeline.finish(), titling]);
      // Claims are extracted while the reply streams, before the provider says which model answered.
      if (answeredBy) db.setAnswerModel(chat.id, assistant.id, answeredBy);
      if (text) {
        await summarizeMessage({ llm, model: settings.checkerModel, messageId: assistant.id, minImportance: settings.minImportance });
        const done = db.getMessage(assistant.id);
        if (done) send({ type: "summary", message: done });
      }
    }),
    done,
  );
}
