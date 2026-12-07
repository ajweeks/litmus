// Opting in to the public stats (docs/hallucination-index.md). Server-only.

import crypto from "node:crypto";
import net from "node:net";
import { clientAddress } from "./api";
import { serverSecret } from "./db";
import type { Settings } from "./types";

/**
 * The contributor to record on this request's claims, or null if they don't count.
 *
 * A contributor is the visitor's network address as Cloudflare reports it (CF-Connecting-IP,
 * believed only with TRUST_PROXY=1, see `clientAddress`), so posing as many contributors takes
 * many addresses rather than a cleared browser. An IPv6 visitor is identified by their /64, the
 * block one connection is usually given. Only a keyed hash is stored: unkeyed, every IPv4 address
 * could be hashed and the address read back. Without a trusted proxy there's no address, so
 * nothing is contributed (a local or self-hosted server doesn't feed the public stats).
 */
export function contributorOf(req: Request, settings: Settings): string | null {
  if (!settings.contribute) return null;
  const who = networkOf(clientAddress(req));
  if (!who) return null;
  return crypto.createHmac("sha256", serverSecret("contributor")).update(who).digest("hex").slice(0, 32);
}

/** The address, or for IPv6 its /64 prefix; null if it isn't an IP address. */
export function networkOf(address: string): string | null {
  const ip = address.replace(/^\[|\]$/g, "");
  if (net.isIPv4(ip)) return ip;
  if (!net.isIPv6(ip)) return null;
  // An IPv4 address written as IPv6 (::ffff:1.2.3.4) is the same visitor as 1.2.3.4.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  return expandIPv6(ip).slice(0, 4).join(":") + "::/64";
}

/** The eight 16-bit groups of an IPv6 address, written out in full. */
function expandIPv6(ip: string): string[] {
  const [head, tail] = ip.toLowerCase().split("::");
  const groups = (part?: string) => (part ? part.split(":") : []);
  // A trailing dotted IPv4 part counts as two groups.
  const fix = (gs: string[]) =>
    gs.flatMap((g) => {
      if (!g.includes(".")) return [g];
      const [a, b, c, d] = g.split(".").map(Number);
      return [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
    });
  const h = fix(groups(head));
  const t = fix(groups(tail));
  const full = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  return full.map((g) => g.padStart(4, "0"));
}

/**
 * Settings as a request should use them: contributed claims are all checked, so triage (which
 * skips some) is off while contributing, whatever the request asked for.
 */
export function effectiveSettings(settings: Settings): Settings {
  return settings.contribute ? { ...settings, triageModel: "" } : settings;
}
