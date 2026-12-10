import { jsonBody, jsonError } from "@/lib/api";
import { sessionCookie, signIn } from "@/lib/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Exchange a Turnstile token and/or the password for a session cookie. */
export async function POST(req: Request) {
  const body = await jsonBody(req, 16 * 1024);
  if (body instanceof Response) return body;
  const out = await signIn(req, body);
  if (out.error) return jsonError(out.error, out.status);
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (out.session) headers.set("Set-Cookie", sessionCookie(out.session.token, out.session.maxAge));
  return Response.json({ ok: true }, { headers });
}
