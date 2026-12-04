import { BadRequest, jsonError, readJson } from "@/lib/api";
import { sessionCookie, signIn } from "@/lib/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Exchange a Turnstile token and/or the password for a session cookie. */
export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await readJson(req, 16 * 1024);
  } catch (err) {
    if (err instanceof BadRequest) return jsonError(err.message, err.status);
    throw err;
  }
  const out = await signIn(req, body);
  if (out.error) return jsonError(out.error, out.status);
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (out.session) headers.set("Set-Cookie", sessionCookie(out.session.token, out.session.maxAge));
  return Response.json({ ok: true }, { headers });
}
