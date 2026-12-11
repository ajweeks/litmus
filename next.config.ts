import fs from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

/** The version in package.json, shown in the app so people know which one they're using. */
const version = (JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as { version: string }).version;

const isDev = process.env.NODE_ENV === "development";

/** Turnstile's script and widget (the sign-in captcha, lib/access.ts). */
const TURNSTILE = "https://challenges.cloudflare.com";
/** Cloudflare Web Analytics, which the tunnel's zone injects into pages: its script and where it reports. */
const ANALYTICS_SCRIPT = "https://static.cloudflareinsights.com";
const ANALYTICS_REPORT = "https://cloudflareinsights.com";

/**
 * What pages may load. Model output is rendered as markdown, and a model that read a hostile page
 * can be steered into writing an image whose URL carries the conversation to another server, so
 * images are same-origin only (MessageView shows other images as links). Scripts and fetches stay
 * on this origin too, except the captcha, Cloudflare's analytics and the OpenRouter model list in
 * Settings. React needs inline scripts and styles; dev mode also needs eval.
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' ${TURNSTILE} ${ANALYTICS_SCRIPT}${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self' https://openrouter.ai ${ANALYTICS_REPORT}${isDev ? " ws: wss:" : ""}`,
  `frame-src ${TURNSTILE}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  // The chat id in `?c=` is what grants access to a chat's claims: never send the path to other sites.
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  // Ignored over plain http (local use); behind the tunnel the site is https only.
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
];

const nextConfig: NextConfig = {
  // Node-only: better-sqlite3 is a native module, and undici is the client lib/safeFetch.ts pins.
  serverExternalPackages: ["better-sqlite3", "undici"],
  poweredByHeader: false,
  env: { LITMUS_VERSION: version },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
