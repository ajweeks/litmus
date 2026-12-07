import * as db from "@/lib/db";
import { BadRequest, isId, jsonError, readJson } from "@/lib/api";
import { contributorOf } from "@/lib/contribute";
import { FINAL_STATUSES } from "@/lib/types";
import { hasAccess, unauthorized } from "@/lib/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The user's vote on a claim's verdict: did the checker get it right?
 *
 * Body: `{ chatId, vote: "agree" | "disagree" | null, contribute? }`. The chat id proves the claim
 * is the caller's, as for reading it. `null` takes a vote back. With `contribute` (the user's
 * opt-in to the public stats), the vote is recorded with their contributor hash so it can count.
 * Answers the updated claim.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!hasAccess(req)) return unauthorized();
  let body: Record<string, unknown>;
  try {
    body = await readJson(req, 4096);
  } catch (err) {
    if (err instanceof BadRequest) return jsonError(err.message, err.status);
    throw err;
  }
  const { id } = await ctx.params;
  const claim = isId(id) ? db.getClaim(id) : null;
  if (!claim || !isId(body.chatId) || claim.chatId !== body.chatId) return jsonError("Not found", 404);

  const vote = body.vote;
  if (vote !== "agree" && vote !== "disagree" && vote !== null) return jsonError("Invalid vote.");
  // Only a finished verdict can be judged: not one still running, failed or skipped by triage.
  if (vote && !FINAL_STATUSES.includes(claim.status)) return jsonError("This claim has no verdict to vote on yet.", 409);

  db.setFeedback(claim.id, vote, contributorOf(req, { contribute: body.contribute === true }));
  return Response.json(db.getClaim(claim.id));
}
