// Triage with a decision model (TypeSafe's Jev, Perplexity's Decider, Nace.AI's Drex, ...) through
// OpenRouter's Decisions API, or Jev directly through TypeSafe's own API (same request shape). Decision models return probabilities over a fixed set of options rather
// than generated text, so the confidence is a real distribution, not a number the model wrote out.
// Claims the model is confident are accurate skip the expensive web check.
//
// The Decisions API is alpha: request and response shapes may change.

import { UserError } from "./errors";
import { TRIAGE_CRITERIA, TRIAGE_INSTRUCTIONS } from "./prompts";
import { ProviderError, statusMessage } from "./sse";
import { stopSignal } from "./stop";

const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/alpha/decisions";
const TYPESAFE_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const TYPESAFE_INPUT_USD_PER_M = 0.042; // output tokens are free

/** OpenRouter ids are "vendor/model"; TypeSafe's own are bare ("jev-latest"). */
export const triageProvider = (model: string): "openrouter" | "typesafe" =>
  /^jev-[\w.\-]+$/.test(model) ? "typesafe" : "openrouter";

/** Suggestions for the settings field; any OpenRouter decision-model id works. */
export const DECISION_MODELS = [
  { id: "jev-latest", label: "Jev (TypeSafe key)" },
  { id: "~typesafe/jev-latest", label: "Jev (OpenRouter key)" },
  { id: "perplexity/pplx-decider-v1.2", label: "Decider v1.2 (Perplexity)" },
  { id: "perplexity/pplx-decider-flash-v1.2", label: "Decider Flash v1.2 (Perplexity)" },
];

/** Model ids are passed through to OpenRouter, so restrict them to a safe charset. */
export const isValidTriageModel = (model: string) => model === "" || /^~?[\w.\-/:]{1,100}$/.test(model);

export interface TriageScore {
  /** Probability (0–1) that the claim is accurate. The only share the skip decision uses. */
  pAccurate: number;
  /**
   * The other two shares, or null when the API leaves them out. A low `pAccurate` can mean the model
   * doubts the claim (`pInaccurate`) or only that it holds back (`pUnsure`, which TRIAGE_INSTRUCTIONS
   * asks for on figures, quotes and recent events); these tell the two apart.
   */
  pInaccurate: number | null;
  pUnsure: number | null;
  /** The model version that answered, as reported by the API. */
  model: string;
  costUsd: number;
}

interface DecisionResponse {
  model?: string;
  answers?: Record<string, { choice?: string; probabilities?: Record<string, unknown>; confidence?: number }>;
  usage?: { cost?: number; input_tokens?: number };
}

/**
 * The three shares from a Decisions API response. Throws when there's no usable P(accurate). Values
 * are clamped to 0–1; when all three are present but don't sum to 1 they're rescaled so they do, so
 * shares from different responses compare. Options other than ours are ignored.
 */
export function parseShares(body: unknown): Pick<TriageScore, "pAccurate" | "pInaccurate" | "pUnsure"> {
  const probs = (body as DecisionResponse | null)?.answers?.accuracy?.probabilities;
  // Rescale before clamping: clamping first would distort the proportions of an over-full answer.
  const share = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : null);
  const clamp = (v: number | null) => (v === null ? null : Math.min(1, v));
  const accurate = share(probs?.accurate);
  if (accurate === null) throw new UserError("Decisions API returned no probability.");
  const inaccurate = share(probs?.inaccurate);
  const unsure = share(probs?.unsure);
  if (inaccurate !== null && unsure !== null) {
    const sum = accurate + inaccurate + unsure;
    if (sum > 0 && Math.abs(sum - 1) > 0.01)
      return { pAccurate: accurate / sum, pInaccurate: inaccurate / sum, pUnsure: unsure / sum };
  }
  return { pAccurate: clamp(accurate)!, pInaccurate: clamp(inaccurate), pUnsure: clamp(unsure) };
}

/** Score one claim. Throws on API errors so the caller can fall back to a full check. */
export async function triageClaim(opts: {
  model: string;
  claim: string;
  context: string;
  key: string;
}): Promise<TriageScore> {
  const direct = triageProvider(opts.model) === "typesafe";
  const res = await fetch(direct ? TYPESAFE_ENDPOINT : OPENROUTER_ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${opts.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: opts.model,
      state: { claim: opts.claim, context: opts.context },
      questions: {
        accuracy: { type: "choice", instructions: TRIAGE_INSTRUCTIONS, criteria: TRIAGE_CRITERIA },
      },
    }),
    signal: stopSignal() ? AbortSignal.any([AbortSignal.timeout(30_000), stopSignal()!]) : AbortSignal.timeout(30_000),
  });
  if (!res.ok)
    throw new ProviderError(statusMessage(direct ? "TypeSafe" : "OpenRouter", res.status, await res.text()), res.status);
  const body = (await res.json()) as DecisionResponse;
  const costUsd = direct ? ((body.usage?.input_tokens ?? 0) * TYPESAFE_INPUT_USD_PER_M) / 1e6 : (body.usage?.cost ?? 0);
  return { ...parseShares(body), model: body.model ?? opts.model, costUsd };
}
