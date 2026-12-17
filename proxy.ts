import { NextResponse, type NextRequest } from "next/server";
import { hasAccess, unauthorized } from "@/lib/access";
import { crossSiteWrite } from "@/lib/api";
import { rateLimited } from "@/lib/rateLimit";

/** Reachable without a session: the sign-in page and its API. */
const OPEN = new Set(["/login", "/api/login", "/api/logout"]);

/**
 * In front of every page and API call (not static files):
 *
 * 1. A request rate per network (lib/rateLimit.ts), before anything is read or rendered.
 * 2. API writes from other sites are refused (`crossSiteWrite`).
 * 3. When access is gated (lib/access.ts), everything but the sign-in page and its API needs a
 *    session: pages redirect to /login, API calls get a 401. The API routes check again
 *    themselves, so a matcher slip can't open them.
 */
export function proxy(req: NextRequest) {
  const limited = rateLimited(req);
  if (limited) return limited;
  const { pathname, search } = req.nextUrl;
  if (pathname.startsWith("/api/") && crossSiteWrite(req))
    return Response.json({ error: "Cross-site requests aren't allowed." }, { status: 403 });
  if (OPEN.has(pathname) || hasAccess(req)) return NextResponse.next();
  if (pathname.startsWith("/api/")) return unauthorized();
  const login = new URL("/login", req.url);
  if (pathname !== "/" || search) login.searchParams.set("next", pathname + search);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: ["/((?!_next/static/|_next/image/|favicon\\.ico$).*)"],
};
