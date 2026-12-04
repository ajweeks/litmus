import { BadRequest, isId, jsonError, readJson } from "@/lib/api";
import { hasAccess, unauthorized } from "@/lib/access";
import { stopChats } from "@/lib/stop";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** At most this many chats per request: a browser only has a few running at once. */
const MAX_CHATS = 50;

/**
 * Stop the model calls of every request working on these chats (the Stop button). Closing the
 * stream alone doesn't, because the server finishes a reply's checks after the browser leaves.
 * A chat's id is what grants access to it, as for its claims.
 *
 * Body: `{ chatIds: string[] }`. Answers `{ stopped }`, the number of requests stopped.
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
  const ids = body.chatIds;
  if (!Array.isArray(ids) || ids.length > MAX_CHATS || !ids.every(isId)) return jsonError("Invalid chat ids.");
  return Response.json({ stopped: stopChats(ids) }, { headers: { "Cache-Control": "no-store" } });
}
