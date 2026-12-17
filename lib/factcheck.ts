// The fact-checking pipeline: extract claims from a passage, optionally triage them with a cheap
// model, then verify the rest with web search.

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import * as db from "./db";
import { estimateCost, inputTokens, webSearchTool } from "./anthropic";
import { LIMITS, sharedVerdicts } from "./config";
import { UserError } from "./errors";
import { isHttpUrl, sourceKey, stripTracking } from "./links";
import { complete, describeError, generateText, Llm, research } from "./llm";
import { providerOf } from "./models";
import { TITLE_SYSTEM, withPrompts, type PromptSet } from "./prompts";
import { verifyQuote } from "./sources";
import { stopOptions } from "./stop";
import { locate } from "./text";
import { triageClaim, triageProvider } from "./triage";
import type { ChatMessage, Claim, Importance, Settings, Strictness } from "./types";
import { isNotableProblem, isReusable, VOLATILITY_TTL_MS } from "./types";

/** Calls take an Llm; the evals pass a bare Anthropic client instead. Prompts default to litmus's own. */
type WithLlm = { llm?: Llm; client?: Anthropic; prompts?: Partial<PromptSet> };
const llmOf = (a: WithLlm) => a.llm ?? Llm.fromClient(a.client!);

/** The JSON text a model returned, without the code fence some wrap it in. */
const parseJson = (text: string): unknown => JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));

// ---------- extraction ----------

const ExtractionSchema = z.object({
  claims: z.array(
    z.object({
      quote: z.string(),
      claim: z.string(),
      category: z.enum(["empirical", "interpretive", "framing"]),
      duplicate_of: z.string().nullable(),
      related_ids: z.array(z.string()),
    }),
  ),
});

// ExtractionSchema as plain JSON Schema, for providers called without the SDK's zod helper.
const EXTRACTION_JSON_SCHEMA = {
  type: "object",
  properties: {
    claims: {
      type: "array",
      items: {
        type: "object",
        properties: {
          quote: { type: "string" },
          claim: { type: "string" },
          category: { type: "string", enum: ["empirical", "interpretive", "framing"] },
          duplicate_of: { anyOf: [{ type: "string" }, { type: "null" }] },
          related_ids: { type: "array", items: { type: "string" } },
        },
        required: ["quote", "claim", "category", "duplicate_of", "related_ids"],
        additionalProperties: false,
      },
    },
  },
  required: ["claims"],
  additionalProperties: false,
};

export interface ExtractArgs extends WithLlm {
  model: string;
  strictness: Strictness;
  chatId: string;
  messageId: string;
  userQuestion: string;
  /** What the user wants to know, standalone (`focusQuestion`); `userQuestion` stands in if absent. */
  userFocus?: string;
  /** When the user asked (`questionAskedAt`), so relative times in the answer get real dates. */
  askedAt?: number | null;
  replySoFar: string;
  passage: string;
  /** Offset of `passage` within the full message text. */
  passageOffset: number;
  /** Quotes already extracted from this message (when retrying): claims for them are skipped. */
  skipQuotes?: Set<string>;
  /** The model that wrote the answer, recorded on each claim for the public stats. */
  answerModel?: string | null;
  /** Contributor hash when the user opted in to the public stats (`lib/contribute.ts`). */
  contributor?: string | null;
}

/** A quote reduced to its words, for spotting the same span extracted twice. */
export const quoteKey = (q: string) => q.toLowerCase().replace(/\s+/g, " ").trim();

export async function extractClaims(a: ExtractArgs): Promise<Claim[]> {
  const chatClaims = db.recentChatClaims(a.chatId);
  const known = dedupeById([...chatClaims, ...db.recentVerifiedClaims(40)]);
  const knownIds = new Set(known.map((k) => k.id));

  const P = withPrompts(a.prompts);
  const system = P.extractorSystem(a.strictness);
  const user = P.extractorUser({
    userQuestion: a.userQuestion,
    userFocus: a.userFocus,
    askedAt: a.askedAt ? askedOn(a.askedAt) : undefined,
    replySoFar: a.replySoFar,
    passage: a.passage,
    known,
  });
  let items: z.infer<typeof ExtractionSchema>["claims"];
  let usage: { input: number; output: number; cost: number };
  if (providerOf(a.model) === "anthropic") {
    const res = await llmOf(a).anthropic().messages.parse({
      model: a.model,
      max_tokens: 8000,
      output_config: { effort: "low", format: zodOutputFormat(ExtractionSchema) },
      system,
      messages: [{ role: "user", content: user }],
    }, stopOptions());
    if (res.stop_reason === "refusal") return [];
    items = res.parsed_output?.claims ?? [];
    usage = { input: inputTokens(res.usage), output: res.usage.output_tokens, cost: estimateCost(a.model, res.usage) };
  } else {
    const res = await complete(llmOf(a), {
      model: a.model,
      system,
      user,
      schema: { name: "claims", schema: EXTRACTION_JSON_SCHEMA },
      maxTokens: 8000,
    });
    if (res.refused) return [];
    items = ExtractionSchema.parse(parseJson(res.text)).claims;
    usage = { input: res.usage.inputTokens, output: res.usage.outputTokens, cost: res.usage.costUsd };
  }

  const claims: Claim[] = [];
  const seenQuotes = new Set<string>();
  for (const raw of items.slice(0, LIMITS.claimsPerPassage)) {
    const item = { ...raw, quote: raw.quote.trim().slice(0, LIMITS.quoteChars), claim: raw.claim.trim().slice(0, LIMITS.claimChars) };
    const key = quoteKey(item.quote);
    if (!item.quote || !item.claim || a.skipQuotes?.has(key) || seenQuotes.has(key)) continue;
    seenQuotes.add(key);
    const at = locate(a.passage, item.quote);
    const duplicateOf = item.duplicate_of && knownIds.has(item.duplicate_of) ? item.duplicate_of : null;
    const claim = db.insertClaim({
      chatId: a.chatId,
      messageId: a.messageId,
      quote: item.quote,
      startOffset: at ? a.passageOffset + at[0] : -1,
      endOffset: at ? a.passageOffset + at[1] : -1,
      claim: item.claim,
      category: item.category,
      strictness: a.strictness,
      extractorModel: a.model,
      duplicateOf,
      answerModel: a.answerModel,
      contributor: a.contributor,
    });
    for (const rel of item.related_ids.slice(0, LIMITS.relatedIds)) if (knownIds.has(rel)) db.linkClaims(claim.id, rel);
    if (duplicateOf) db.linkClaims(claim.id, duplicateOf);
    claims.push(claim);
  }

  // Split the extraction call's cost evenly across the claims it produced, or put it on the
  // message when there were none (so it still shows up in the usage meter).
  if (claims.length) spreadUsage(claims, usage.input, usage.output, usage.cost);
  else db.addCheckUsage(a.messageId, usage.input + usage.output, usage.cost);
  return claims.map((c) => db.getClaim(c.id)!);
}

function spreadUsage(claims: Claim[], inTok: number, outTok: number, cost: number) {
  const n = claims.length;
  for (const c of claims) db.addClaimUsage(c.id, Math.round(inTok / n), Math.round(outTok / n), cost / n);
}

function dedupeById<T extends { id: string }>(xs: T[]): T[] {
  const seen = new Set<string>();
  return xs.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
}

// ---------- reuse ----------

/**
 * Follow a duplicate match to the current verdict for that proposition: through a reused copy
 * to its original, then along any chain of newer verifications.
 */
function currentVersion(id: string, chatId: string): Claim | null {
  // Old links can outlive a change to the sharing setting. Neither copying nor superseding
  // a verdict should follow one into a different chat when sharing is off.
  const shared = sharedVerdicts();
  const lookup = (id: string) => {
    const c = db.getClaim(id);
    return shared || c?.chatId === chatId ? c : null;
  };
  let c = lookup(id);
  if (c?.reusedFrom) c = lookup(c.reusedFrom);
  for (let hops = 0; c?.supersededBy && hops < 20; hops++) c = lookup(c.supersededBy);
  return c;
}

/** A trustworthy, unexpired verdict this claim can copy instead of being checked again. */
export function reusableVerdict(claim: Claim): Claim | null {
  if (!claim.duplicateOf) return null;
  const prior = currentVersion(claim.duplicateOf, claim.chatId);
  if (!prior || prior.id === claim.id || !isReusable(prior)) return null;
  return prior;
}

function copyVerdict(claim: Claim, prior: Claim, answerSources?: string[]): Claim {
  const keys = new Set((answerSources ?? []).map(sourceKey));
  db.saveVerdict(claim.id, {
    status: prior.status,
    confidence: prior.confidence,
    summary: prior.summary,
    correction: prior.correction,
    importance: prior.importance,
    volatility: prior.volatility,
    expiresAt: prior.expiresAt,
    verifierModel: prior.verifierModel,
    inputTokens: 0,
    outputTokens: 0,
    searchCount: 0,
    costUsd: 0,
    reusedFrom: prior.id,
    // Whether a source is one this answer relied on depends on this answer, not the earlier one.
    sources: prior.sources.map((src) => ({ ...src, citedByAnswer: keys.has(sourceKey(src.url)) })),
    answerSources,
  });
  return db.getClaim(claim.id)!;
}

// ---------- verification ----------

const VERDICT_TOOL: Anthropic.Tool = {
  name: "submit_verdict",
  description: "Record the final verdict for the claim. Call exactly once, after researching.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      verdict: {
        type: "string",
        enum: ["supported", "partially_supported", "misleading", "refuted", "unverifiable"],
      },
      importance: { type: "string", enum: ["minor", "moderate", "major"] },
      volatility: { type: "string", enum: ["stable", "slow", "fast"] },
      confidence: { type: "number" },
      summary: { type: "string" },
      correction: { type: "string" },
      sources: {
        type: "array",
        items: {
          type: "object",
          properties: {
            url: { type: "string" },
            title: { type: "string" },
            quote: { type: "string" },
            stance: { type: "string", enum: ["supports", "contradicts", "context"] },
          },
          required: ["url", "title", "quote", "stance"],
          additionalProperties: false,
        },
      },
    },
    required: ["verdict", "importance", "volatility", "confidence", "summary", "correction", "sources"],
    additionalProperties: false,
  },
};

/**
 * What a verifier must hand back. Claude's strict tool guarantees the shape; other providers'
 * JSON is checked here before anything reaches the database, so a malformed verdict becomes a
 * failed check rather than a bad row.
 */
const VerdictSchema = z.object({
  verdict: z.enum(["supported", "partially_supported", "misleading", "refuted", "unverifiable"]),
  importance: z.enum(["minor", "moderate", "major"]).catch("minor"),
  volatility: z.enum(["stable", "slow", "fast"]).catch("slow"),
  confidence: z.coerce.number().catch(0.5).transform((c) => (Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : 0.5)),
  summary: z.string().catch("").transform((t) => t.trim().slice(0, 2000)),
  correction: z.string().catch("").transform((t) => t.trim().slice(0, 4000)),
  sources: z
    .array(
      z.object({
        url: z.string().transform((u) => stripTracking(u.trim())),
        title: z.string().catch("").transform((t) => t.slice(0, 500)),
        quote: z.string().catch("").transform((t) => t.slice(0, 2000)),
        stance: z.enum(["supports", "contradicts", "context"]).catch("context"),
      }),
    )
    .catch([])
    // Only web addresses can be shown as links, and each URL once.
    .transform((xs) => xs.filter((s, i, all) => isHttpUrl(s.url) && all.findIndex((o) => o.url === s.url) === i).slice(0, LIMITS.sources)),
});

type VerdictInput = z.infer<typeof VerdictSchema>;

/** Parse a verdict a model produced; throws a readable error when it isn't one. */
export function parseVerdict(raw: unknown): VerdictInput {
  const res = VerdictSchema.safeParse(raw);
  if (!res.success) throw new UserError("The verifier returned a malformed verdict.");
  return res.data;
}

export interface VerifyArgs extends WithLlm {
  model: string;
  claim: Claim;
  context: string;
  /** Re-check even when an earlier verdict could be reused. */
  force?: boolean;
  /** Optional collector for every API response, e.g. for eval transcripts. */
  log?: Anthropic.Message[];
  /** Restrict web search to these domains (apps with a list of trusted sources). */
  allowedDomains?: string[];
  /** Pages the answer relied on: the checker looks for confirmation elsewhere (see `verifyText`). */
  answerSources?: string[];
}

export interface VerifiedText {
  verdict: VerdictInput;
  sources: (VerdictInput["sources"][number] & { retrieved: boolean; citedByAnswer: boolean })[];
  inputTokens: number;
  outputTokens: number;
  searches: number;
  costUsd: number;
}

export interface VerifyTextArgs extends WithLlm {
  model: string;
  /** The standalone claim to check. */
  claim: string;
  /** Its original wording. */
  quote: string;
  context: string;
  strictness?: Strictness;
  maxSearches?: number;
  allowedDomains?: string[];
  /**
   * Pages the answer being checked relied on (cited, read or linked). The verifier is asked to
   * confirm the claim from other pages, falling back on these only when nothing else bears on it,
   * and each source it cites is marked `citedByAnswer` when it is one of them.
   */
  answerSources?: string[];
  log?: Anthropic.Message[];
}

/**
 * Check one claim with web search and return the verdict without touching the database. This is
 * the verifier an app built on litmus calls with its own prompts; `verifyClaim` wraps it for the
 * chat. Throws when the model gives no usable verdict.
 */
export async function verifyText(args: VerifyTextArgs): Promise<VerifiedText> {
  const { model, log } = args;
  const P = withPrompts(args.prompts);
  const strictness = args.strictness ?? "facts";
  const today = new Date().toISOString().slice(0, 10);
  const maxSearches = args.maxSearches ?? (strictness === "facts" ? 3 : 5);
  const answerSources = args.answerSources ?? [];
  const answerKeys = new Set(answerSources.map(sourceKey));
  const userPrompt = P.verifierUser(args.claim, args.quote, args.context, answerSources);
  const retrievedUrls = new Set<string>();
  /** Verbatim page text the search API attached to the model's citations, by URL. */
  const citedText = new Map<string, string[]>();
  let usageIn = 0,
    usageOut = 0,
    searches = 0,
    cost = 0;
  let verdict: VerdictInput | null = null;

  if (providerOf(model) !== "anthropic") {
    // Other providers research with their own web search and write the verdict out; a second,
    // structured call turns that write-up into the record.
    const llm = llmOf(args);
    const found = await research(llm, {
      model,
      system: P.verifierSystem(strictness, today, "notes"),
      user: userPrompt,
      maxSearches,
      allowedDomains: args.allowedDomains,
    });
    if (!found.text.trim()) throw new UserError("The verifier model declined to check this claim.");
    // Source URLs in the verdict have tracking stripped (see VerdictSchema), so match on that form.
    found.retrievedUrls.forEach((u) => retrievedUrls.add(stripTracking(u)));
    found.citedText.forEach((t, u) => citedText.set(stripTracking(u), t));
    const record = await complete(llm, {
      model,
      system: P.verdictRecordSystem,
      user: P.verdictRecordUser(found.text, [...found.retrievedUrls]),
      schema: { name: "verdict", schema: VERDICT_TOOL.input_schema as Record<string, unknown> },
      maxTokens: 4000,
    });
    usageIn = found.usage.inputTokens + record.usage.inputTokens;
    usageOut = found.usage.outputTokens + record.usage.outputTokens;
    searches = found.usage.searches;
    cost = found.usage.costUsd + record.usage.costUsd;
    if (record.refused) throw new UserError("The verifier model declined to check this claim.");
    verdict = parseVerdict(parseJson(record.text));
  } else {
    const messages: Anthropic.MessageParam[] = [{ role: "user", content: userPrompt }];
    let nudged = false;
    for (let turn = 0; turn < 6 && !verdict; turn++) {
      const res = await llmOf(args).anthropic().messages.create({
        model,
        max_tokens: 16000,
        output_config: { effort: "low" },
        system: P.verifierSystem(strictness, today),
        tools: [webSearchTool(model, maxSearches, args.allowedDomains), VERDICT_TOOL],
        messages,
      }, stopOptions());
      log?.push(res);
      usageIn += inputTokens(res.usage);
      usageOut += res.usage.output_tokens;
      searches += res.usage.server_tool_use?.web_search_requests ?? 0;
      cost += estimateCost(model, res.usage);

      for (const block of res.content) {
        if (block.type === "web_search_tool_result" && Array.isArray(block.content))
          for (const r of block.content) retrievedUrls.add(stripTracking(r.url));
        if (block.type === "text")
          for (const c of block.citations ?? [])
            if (c.type === "web_search_result_location") {
              const url = stripTracking(c.url);
              citedText.set(url, [...(citedText.get(url) ?? []), c.cited_text]);
            }
        if (block.type === "tool_use" && block.name === "submit_verdict") verdict = parseVerdict(block.input);
      }
      if (verdict) break;
      if (res.stop_reason === "refusal") throw new UserError("The verifier model declined to check this claim.");

      messages.push({ role: "assistant", content: res.content });
      if (res.stop_reason === "pause_turn") continue;
      if (nudged) break;
      nudged = true;
      messages.push({ role: "user", content: "Call submit_verdict now with your verdict." });
    }
  }
  if (!verdict) throw new UserError("The verifier finished without a verdict.");

  // Only keep quotes that are verifiably on the page; URLs the search didn't return get no quote.
  const sources = await Promise.all(
    verdict.sources.map(async (s) => {
      const retrieved = retrievedUrls.has(s.url);
      const checked = retrieved ? await verifyQuote(s.url, s.quote, citedText.get(s.url) ?? []) : { quote: "", verified: false, page: null };
      const citedByAnswer = answerKeys.has(sourceKey(s.url));
      return { ...s, quote: checked.quote, quoteVerified: checked.verified, page: checked.page, retrieved, citedByAnswer };
    }),
  );
  return { verdict, sources, inputTokens: usageIn, outputTokens: usageOut, searches, costUsd: cost };
}

export async function verifyClaim(args: VerifyArgs): Promise<Claim> {
  const { model, claim, context, force } = args;
  // Copy a trustworthy, fresh verdict for the same proposition instead of searching again.
  const prior = force ? null : reusableVerdict(claim);
  if (prior) return copyVerdict(claim, prior, args.answerSources);

  db.setClaimStatus(claim.id, "verifying");
  let partial = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  try {
    const found = await verifyText({
      llm: args.llm,
      client: args.client,
      prompts: args.prompts,
      model,
      claim: claim.claim,
      quote: claim.quote,
      context,
      strictness: claim.strictness,
      allowedDomains: args.allowedDomains,
      answerSources: args.answerSources,
      log: args.log,
    });
    partial = found;
    const { verdict, sources } = found;
    const isProblem = verdict.verdict !== "supported" && verdict.verdict !== "unverifiable";
    const ttl = VOLATILITY_TTL_MS[verdict.volatility];
    db.saveVerdict(claim.id, {
      status: verdict.verdict,
      confidence: verdict.confidence,
      summary: verdict.summary,
      correction: isProblem ? verdict.correction || null : null,
      importance: isProblem ? verdict.importance : null,
      volatility: verdict.volatility,
      expiresAt: ttl === null ? null : Date.now() + ttl,
      verifierModel: model,
      inputTokens: found.inputTokens,
      outputTokens: found.outputTokens,
      searchCount: found.searches,
      costUsd: found.costUsd,
      reusedFrom: null,
      sources,
      answerSources: args.answerSources,
    });

    // A fresh check of a proposition that was already in the database replaces the old verdict,
    // whether it agrees or not: it's newer, and the old one wasn't trustworthy enough to reuse.
    if (claim.duplicateOf) {
      const old = currentVersion(claim.duplicateOf, claim.chatId);
      if (old && old.id !== claim.id) db.supersede(old.id, claim.id);
    }
  } catch (err) {
    db.addClaimUsage(claim.id, partial.inputTokens, partial.outputTokens, partial.costUsd);
    db.setClaimStatus(claim.id, "error", describeError(err));
  }
  return db.getClaim(claim.id)!;
}

// ---------- summary ----------

/**
 * Once every claim in a message is checked, write a one-line digest of the notable problems
 * (or clear it when there are none) and store it on the message.
 */
export async function summarizeMessage(opts: WithLlm & {
  model: string;
  messageId: string;
  /** Routes pass the owning chat. Library callers can use the current message's owner. */
  chatId?: string;
  minImportance: Importance;
}): Promise<string | null> {
  // Claims outlive their messages. The same browser-supplied ID can have claims in several chats.
  const chatId = opts.chatId ?? db.getMessage(opts.messageId)?.chatId;
  if (!chatId) return null;
  const claims = db.listClaims({ chatId, messageId: opts.messageId });
  if (claims.some((c) => c.status === "pending" || c.status === "verifying")) return null;
  const problems = claims.filter((c) => isNotableProblem(c, opts.minImportance));
  if (!problems.length) {
    db.setCheckSummary(opts.messageId, null);
    return null;
  }
  try {
    const P = withPrompts(opts.prompts);
    const res = await generateText(llmOf(opts), {
      model: opts.model,
      system: P.summarySystem,
      user: P.summaryUser(problems),
      maxTokens: 2000,
    });
    db.addCheckUsage(opts.messageId, res.usage.inputTokens + res.usage.outputTokens, res.usage.costUsd);
    const text = res.text.replace(/\s+/g, " ").trim();
    if (res.refused || !text) return null;
    db.setCheckSummary(opts.messageId, text);
    return text;
  } catch (err) {
    console.error("summary failed:", describeError(err));
    return null;
  }
}

// ---------- orchestration ----------

/** Limits how many verifications run at once per pipeline. */
export function semaphore(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) await new Promise<void>((r) => queue.push(r));
    else active++;
    try {
      return await fn();
    } finally {
      // A waiter inherits this slot directly, so `active` never exceeds `limit`.
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}

export interface TriageConfig {
  /** OpenRouter decision-model id; empty = triage off. */
  model: string;
  threshold: number;
  auditRate: number;
  /** Key for the triage model's service (OpenRouter or TypeSafe). */
  key: string | null;
}

/** Triage as the user's settings ask for it, with the key the request brought for its service. */
export function triageConfig(llm: Llm, s: Pick<Settings, "triageModel" | "triageThreshold" | "auditRate">): TriageConfig {
  return { model: s.triageModel, threshold: s.triageThreshold, auditRate: s.auditRate, key: llm.keys[triageProvider(s.triageModel)] ?? null };
}

/**
 * Score each claim with the decision model and mark the confident ones "skipped". A random
 * `auditRate` share of would-be-skipped claims is checked anyway, which over time measures how
 * well the model's probabilities predict the real verdict. Returns the claims still to check.
 */
async function triage(
  cfg: TriageConfig,
  claims: Claim[],
  context: string,
  emit: (c: Claim) => void,
  llm: Llm,
  onError?: (message: string) => void,
) {
  if (!cfg.model || !cfg.key || !claims.length) return claims;
  const key = cfg.key;
  const provider = triageProvider(cfg.model);
  const results = await Promise.all(
    claims.map(async (c): Promise<Claim> => {
      let score;
      try {
        score = await llm.track(provider, () => triageClaim({ model: cfg.model, claim: c.claim, context, key }));
      } catch (err) {
        console.error("triage failed, checking instead:", describeError(err));
        onError?.(`Triage didn't work, so every claim gets the full check. ${describeError(err)}`);
        return c;
      }
      db.addClaimUsage(c.id, 0, 0, score.costUsd);
      const confident = score.pAccurate >= cfg.threshold;
      const audit = confident && Math.random() < cfg.auditRate;
      db.setTriage(c.id, {
        confidence: score.pAccurate,
        inaccurate: score.pInaccurate,
        unsure: score.pUnsure,
        model: score.model,
        audit,
        skip: confident && !audit,
      });
      return db.getClaim(c.id)!;
    }),
  );
  results.filter((c) => c.status === "skipped").forEach(emit);
  return results.filter((c) => c.status !== "skipped");
}

/**
 * Runs fact-checking for one assistant message as it streams. Call `addPassage` for each
 * completed passage and `finish` once the message is done; every claim update goes to `emit`.
 */
export function createPipeline(opts: {
  llm: Llm;
  model: string;
  /** Prompts to use instead of litmus's own (an app's language or domain). */
  prompts?: Partial<PromptSet>;
  /** Restrict the verifier's web search to these domains. */
  allowedDomains?: string[];
  /**
   * The pages the answer has relied on so far (`answerSources` in lib/links.ts). Read as each
   * claim's check starts, since a streaming answer keeps citing; the checker looks elsewhere first.
   */
  answerSources?: () => string[];
  strictness: Strictness;
  triage: TriageConfig;
  chatId: string;
  messageId: string;
  userQuestion: string;
  /**
   * What the user wants to know (`focusQuestion`). A promise so the reply can start streaming while
   * it's worked out; extraction waits for it. `userQuestion` stands in if absent.
   */
  userFocus?: string | Promise<string>;
  /** When the user asked (`questionAskedAt`): given to the extractor, triage and verifier. */
  askedAt?: number | null;
  emit: (claim: Claim) => void;
  /** Called with the number of passages currently being scanned for claims. */
  onExtracting?: (active: number) => void;
  /** A step failed in a way the user should hear about (e.g. the checker's key was rejected). */
  onError?: (message: string) => void;
  /** Quotes already extracted from this message, when re-checking it. */
  skipQuotes?: Set<string>;
  /** The model that wrote the answer, recorded on each claim. */
  answerModel?: string | null;
  /** Contributor hash when the user opted in to the public stats (`lib/contribute.ts`). */
  contributor?: string | null;
  /** A retry shares its verifier slots with checks of previously extracted claims. */
  verificationLimit?: ReturnType<typeof semaphore>;
}) {
  const limit = opts.verificationLimit ?? semaphore(4);
  const tasks: Promise<unknown>[] = [];
  let extracting = 0;
  const setExtracting = (delta: number) => opts.onExtracting?.((extracting += delta));

  function addPassage(passage: string, passageOffset: number, replySoFar: string) {
    // Very long answers are checked up to a limit; the rest is left unchecked rather than
    // turned into hundreds of extraction calls.
    if (passageOffset >= LIMITS.checkChars) return;
    if (passageOffset + passage.length > LIMITS.checkChars) passage = passage.slice(0, LIMITS.checkChars - passageOffset);
    if (!passage.trim()) return;
    // The full reply context is sent separately from the passage, with the same scan limit.
    replySoFar = replySoFar.slice(0, LIMITS.checkChars);
    tasks.push(
      (async () => {
        let claims: Claim[];
        let focus: string;
        setExtracting(1);
        try {
          focus = (await opts.userFocus) || opts.userQuestion;
          claims = await extractClaims({ ...opts, userFocus: focus, passage, passageOffset, replySoFar });
        } catch (err) {
          console.error("extraction failed:", describeError(err));
          opts.onError?.(`Couldn't pull claims out of this answer. ${describeError(err)}`);
          return;
        } finally {
          setExtracting(-1);
        }
        claims.forEach(opts.emit);

        // Reuse trustworthy earlier verdicts first; triage only what's left.
        const fresh: Claim[] = [];
        for (const c of claims) {
          const prior = reusableVerdict(c);
          if (prior) opts.emit(copyVerdict(c, prior, opts.answerSources?.()));
          else fresh.push(c);
        }
        const triageContext = opts.askedAt ? `${focus}\n\nAsked on ${askedOn(opts.askedAt)}.` : focus;
        const toCheck = await triage(opts.triage, fresh, triageContext, opts.emit, opts.llm, opts.onError);

        const context = checkContext({ question: opts.userQuestion, focus, excerpt: passage, askedAt: opts.askedAt });
        await Promise.all(
          toCheck.map((c) =>
            limit(() => {
              opts.emit({ ...c, status: "verifying" });
              return verifyClaim({ ...opts, claim: c, context, force: true, answerSources: opts.answerSources?.() }).then((done) => {
                opts.emit(done);
                if (done.status === "error" && done.error) opts.onError?.(`Couldn't check a claim. ${done.error}`);
              });
            }),
          ),
        );
      })(),
    );
  }

  async function finish() {
    const results = await Promise.all(tasks);
    // Some providers send their citations only after the answer text. Refresh early checks
    // against the final list so a same-source verdict isn't labelled independent or reused.
    const sources = opts.answerSources?.();
    if (tasks.length && sources) db.reconcileAnswerSources(opts.chatId, opts.messageId, sources).forEach(opts.emit);
    return results;
  }

  return { addPassage, finish };
}

/**
 * Splits streaming text into passages at paragraph breaks outside code fences, so
 * extraction can start before the whole reply has arrived. `next` is called with the whole
 * reply so far on every delta; it scans only the new text, remembering where it was.
 */
export function createChunker(minChars = 600) {
  let emittedUpTo = 0;
  /** Scanning state: the first unscanned index, the start of the current line, and whether it's inside a fence. */
  let pos = 0;
  let lineStart = 0;
  let inFence = false;
  /** The most recent paragraph boundary after `emittedUpTo`, or -1. */
  let cut = -1;

  function scan(full: string) {
    if (full.length < pos) {
      // The text was replaced rather than extended: start over.
      pos = lineStart = 0;
      inFence = false;
      cut = -1;
    }
    for (let i = pos; i < full.length; i++) {
      if (full[i] !== "\n") continue;
      const line = full.slice(lineStart, i);
      if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
      // A blank line ends a paragraph; the line after it starts at i + 1.
      if (!inFence && line.trim() === "" && lineStart > emittedUpTo) cut = lineStart;
      lineStart = i + 1;
    }
    pos = full.length;
  }

  return {
    /** Returns [start, end) of a newly completed passage, if there is one. */
    next(full: string): [number, number] | null {
      scan(full);
      if (cut > emittedUpTo && cut - emittedUpTo >= minChars) {
        const range: [number, number] = [emittedUpTo, cut];
        emittedUpTo = cut;
        cut = -1;
        return range;
      }
      return null;
    },
    /** Everything after the last passage, once the text is complete. */
    rest(full: string): [number, number] | null {
      if (emittedUpTo >= full.length) return null;
      const range: [number, number] = [emittedUpTo, full.length];
      emittedUpTo = full.length;
      cut = -1;
      return range;
    },
  };
}

// ---------- what the user is asking ----------

/** The user's own messages, oldest first: what they typed, not the automatic correction requests. */
export const userQuestions = (messages: Pick<ChatMessage, "role" | "kind" | "content">[]): string[] =>
  messages.filter((m) => m.role === "user" && m.kind === "normal" && m.content.trim()).map((m) => m.content.trim());

/**
 * When the user asked their latest question (ms since epoch), or null. "The last three days" or "the
 * current CEO" mean something different a month later, so the checkers are told.
 */
export function questionAskedAt(messages: Pick<ChatMessage, "role" | "kind" | "content" | "createdAt">[]): number | null {
  const asked = messages.filter((m) => m.role === "user" && m.kind === "normal" && m.content.trim());
  const t = asked[asked.length - 1]?.createdAt;
  return typeof t === "number" && Number.isFinite(t) && t > 0 ? t : null;
}

/** Made once: toLocaleDateString would build a new formatter on every call. */
const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** "Friday 23 October 2026, 09:34 UTC": a time for the prompts, unambiguous across locales. */
export function askedOn(ms: number): string {
  const d = new Date(ms);
  return `${DAY.format(d).replace(",", "")}, ${d.toISOString().slice(11, 16)} UTC`;
}

/** How many of the user's latest messages `focusQuestion` reads, and how much of each. */
const FOCUS_MESSAGES = 6;
const FOCUS_CHARS = 1500;

/**
 * What the user wants to know now, as standalone sentences, so the checkers can tell which claims
 * matter and resolve follow-ups like "what about the second one?". A first question is its own
 * answer; later ones take one short call to the checker model, recorded against `messageId`. If
 * that fails, the recent questions are quoted instead.
 */
export async function focusQuestion(
  opts: WithLlm & { model: string; messageId: string; questions: string[] },
): Promise<string> {
  const recent = opts.questions.slice(-FOCUS_MESSAGES).map((q) => q.slice(0, FOCUS_CHARS));
  if (recent.length <= 1) return recent[0] ?? "";
  const fallback = `Earlier, the user asked:\n${recent.slice(0, -1).map((q) => `- ${q}`).join("\n")}\nNow they ask: ${recent[recent.length - 1]}`;
  try {
    const P = withPrompts(opts.prompts);
    const res = await generateText(llmOf(opts), {
      model: opts.model,
      system: P.focusSystem,
      user: P.focusUser(recent),
      maxTokens: 1000,
    });
    db.addCheckUsage(opts.messageId, res.usage.inputTokens + res.usage.outputTokens, res.usage.costUsd);
    const text = res.text.trim();
    return res.refused || !text ? fallback : text;
  } catch (err) {
    console.error("focus failed:", describeError(err));
    return fallback;
  }
}

/** The conversation context a claim is verified with: what was asked and when, and the part of the answer it's from. */
export function checkContext(a: { question: string; focus?: string; excerpt: string; askedAt?: number | null }): string {
  const parts = [`User asked: ${a.question}`];
  if (a.askedAt) parts.push(`Asked on: ${askedOn(a.askedAt)}`);
  if (a.focus && a.focus.trim() !== a.question.trim()) parts.push(`What the user wants to know: ${a.focus}`);
  parts.push(`Assistant replied (excerpt): ${a.excerpt}`);
  return parts.join("\n\n");
}

// ---------- chat title ----------

/** A few-word title for a chat, from its first question and answer, like a sidebar entry. */
export async function titleChat(opts: WithLlm & { model: string; messageId: string; question: string; answer: string }) {
  try {
    const res = await generateText(llmOf(opts), {
      model: opts.model,
      system: TITLE_SYSTEM,
      user: `<question>\n${opts.question.slice(0, 2000)}\n</question>\n\n<answer>\n${opts.answer.slice(0, 2000)}\n</answer>`,
      maxTokens: 200,
    });
    db.addCheckUsage(opts.messageId, res.usage.inputTokens + res.usage.outputTokens, res.usage.costUsd);
    const title = res.text.replace(/\s+/g, " ").replace(/^["'\s]+|["'.\s]+$/g, "").trim();
    return res.refused || !title ? null : title.slice(0, 80);
  } catch (err) {
    console.error("title failed:", describeError(err));
    return null;
  }
}
