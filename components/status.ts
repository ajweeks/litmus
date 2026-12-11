import type { ClaimStatus } from "@/lib/types";

export const STATUS: Record<ClaimStatus, { label: string }> = {
  pending: { label: "Queued" },
  verifying: { label: "Checking" },
  supported: { label: "Supported" },
  partially_supported: { label: "Partly right" },
  misleading: { label: "Misleading" },
  refuted: { label: "Incorrect" },
  unverifiable: { label: "Unverified" },
  skipped: { label: "Not checked" },
  error: { label: "Check failed" },
};

/** Lower sorts first: problems before confirmations. */
export const SEVERITY: Record<ClaimStatus, number> = {
  refuted: 0,
  misleading: 1,
  partially_supported: 2,
  unverifiable: 3,
  error: 4,
  verifying: 5,
  pending: 6,
  supported: 7,
  skipped: 8,
};

/** Label and icon for a status, tolerating a value this build doesn't know (an older or newer record). */
export const statusInfo = (s: string): { label: string } => STATUS[s as ClaimStatus] ?? { label: s.replace(/_/g, " ") };

export const isPending = (s: ClaimStatus) => s === "pending" || s === "verifying";

export function hostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export function formatCost(usd: number): string {
  if (usd === 0) return "$0";
  if (usd < 0.001) return "<$0.001";
  return `$${usd.toFixed(usd < 0.1 ? 3 : 2)}`;
}

/** Why a verdict confirmed only by the answer's own source (`restsOnAnswerSources`) deserves less trust. */
export const SAME_SOURCE =
  "Only the answer's own source confirms this. If that page is wrong, this check wouldn't catch it.";
