import * as db from "@/lib/db";
import { chatParam, isId, isImportance, jsonBody, jsonError } from "@/lib/api";
import { checkContext, focusQuestion, questionAskedAt, summarizeMessage, userQuestions, verifyClaim } from "@/lib/factcheck";
import { answerSources } from "@/lib/links";
import { describeError, llmFromRequest } from "@/lib/llm";
import { beginChatWork, parseChat } from "@/lib/session";
import { isCheckerModel } from "@/lib/models";
import { DEFAULT_SETTINGS } from "@/lib/types";
import { hasAccess, unauthorized } from "@/lib/access";
import { runStoppable } from "@/lib/stop";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** One claim, for the chat it belongs to (?chat=<chat id>). */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!hasAccess(req)) return unauthorized();
  const chat = chatParam(req);
  if (!chat) return jsonError("Missing or invalid chat id.");
  const { id } = await ctx.params;
  const claim = isId(id) ? db.getClaim(id) : null;
  if (!claim || claim.chatId !== chat) return jsonError("Not found", 404);
  return Response.json(claim);
}

/** Re-verify one claim from scratch, e.g. after changing the checker model or prompts. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!hasAccess(req)) return unauthorized();
  const body = await jsonBody(req);
  if (body instanceof Response) return body;
  // The browser sends the chat too: it proves the claim is the caller's, gives the verifier
  // context, and the summary is stored on its message.
  const payload = parseChat(body);
  if (!payload) return jsonError("Invalid chat.");
  const { id } = await ctx.params;
  const claim = isId(id) ? db.getClaim(id) : null;
  if (!claim || claim.chatId !== payload.chat.id) return jsonError("Not found", 404);

  const model = typeof body.model === "string" ? body.model : DEFAULT_SETTINGS.checkerModel;
  const minImportance = isImportance(body.minImportance) ? body.minImportance : DEFAULT_SETTINGS.minImportance;
  if (!isCheckerModel(model)) return jsonError("Invalid settings.");

  const llm = llmFromRequest(req);
  const missing = llm.missingKey(model);
  if (missing) return jsonError(missing, 401);
  const held = beginChatWork(req, payload);
  if (held instanceof Response) return held;
  try {
    const message = db.getMessage(claim.messageId, claim.chatId);
    if (message?.role !== "assistant") return jsonError("Invalid chat.");
    const result = await runStoppable(payload.chat.id, async () => {
      // What the user had asked by the time of the answer, as for the first check.
      const asked = payload.messages.filter((m) => m.createdAt <= message.createdAt);
      const questions = userQuestions(asked);
      const question = questions[questions.length - 1] ?? "";
      const focus = await focusQuestion({ llm, model, messageId: claim.messageId, questions });
      const context = checkContext({ question, focus, excerpt: message.content.slice(0, 4000), askedAt: questionAskedAt(asked) });
      // The pages the answer relied on, from the browser's copy of it, plus any it links to.
      const sent = payload.messages.find((m) => m.id === claim.messageId);
      const sources = answerSources({ cited: sent?.cited, content: message.content });
      const result = await verifyClaim({ llm, model, claim, context, force: true, answerSources: sources });
      // The verdict changed, so the message's digest may be stale.
      await summarizeMessage({ llm, model, chatId: claim.chatId, messageId: claim.messageId, minImportance });
      return result;
    });
    return Response.json({ claim: result, message: db.getMessage(claim.messageId, claim.chatId), keyStatus: llm.statuses() });
  } catch (err) {
    return jsonError(describeError(err), 502);
  } finally {
    held.release();
  }
}
