import { clearedCookie } from "@/lib/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Forget the session cookie. Tokens are stateless, so this signs out this browser only. */
export function POST() {
  return Response.json({ ok: true }, { headers: { "Set-Cookie": clearedCookie(), "Cache-Control": "no-store" } });
}
