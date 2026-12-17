// DeepSeek and Z.ai (GLM) through their OpenAI-style chat completions APIs (plain fetch).
//
// Z.ai runs web search itself (a built-in `web_search` tool whose results come back beside the
// reply). DeepSeek has no built-in search in chat, but sells Search and Fetch endpoints on the same
// key, so it gets them as ordinary function tools that this module runs between turns.

import { UserError } from "../errors";
import { isHttpUrl } from "../links";
import { priceOf } from "../models";
import { providerFetch, readSse } from "../sse";
import type { ToolActivity } from "../types";
import type { CompleteArgs, CompleteResult, ReplyArgs, ReplyResult, ResearchArgs, ResearchResult, Usage } from "./types";
import { addUsage, NO_USAGE } from "./types";

export type CompatProvider = "deepseek" | "zai";

const CHAT_URL: Record<CompatProvider, string> = {
  deepseek: "https://api.deepseek.com/chat/completions",
  zai: "https://api.z.ai/api/paas/v4/chat/completions",
};
const LABEL: Record<CompatProvider, string> = { deepseek: "DeepSeek", zai: "Z.ai" };
const SEARCH_USD: Record<CompatProvider, number> = { deepseek: 0.00075, zai: 0.01 };
const FETCH_USD = 0.00075; // DeepSeek Fetch, per page
const MAX_ROUNDS = 8;

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

interface CompatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

interface WebResult {
  title?: string;
  link?: string;
  url?: string;
  content?: string;
  snippet?: string;
  summary?: string;
}

function toUsage(model: string, u: CompatUsage | undefined): Usage {
  const p = priceOf(model);
  const input = u?.prompt_tokens ?? 0;
  const cached = u?.prompt_cache_hit_tokens ?? u?.prompt_tokens_details?.cached_tokens ?? 0;
  const output = u?.completion_tokens ?? 0;
  const costUsd = ((input - cached) * p.input + cached * (p.cachedInput ?? p.input * 0.1) + output * p.output) / 1e6;
  return { inputTokens: input, outputTokens: output, searches: 0, costUsd };
}

const post = (provider: CompatProvider, key: string, url: string, body: object) =>
  providerFetch(LABEL[provider], url, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

// ---------- DeepSeek's search and fetch, as function tools ----------

const DEEPSEEK_TOOLS = [
  {
    type: "function",
    function: {
      name: "web_search",
      description: "Search the web. Returns titles, URLs and snippets.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Search query, at most 128 characters" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "Read a web page as Markdown.",
      parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    },
  },
];

interface ToolRun {
  activity: ToolActivity;
  /** What goes back to the model. */
  output: string;
  /** URLs and their verbatim text, for the verifier. */
  pages: { url: string; text: string }[];
  usage: Usage;
}

async function runDeepSeekTool(key: string, call: ToolCall, at: number): Promise<ToolRun> {
  let query = "";
  let url = "";
  try {
    const args = JSON.parse(call.function.arguments || "{}");
    if (typeof args?.query === "string") query = args.query.trim().slice(0, 128);
    if (typeof args?.url === "string") url = args.url.trim();
  } catch {
    // Malformed arguments: report the error back to the model below.
  }
  try {
    if (call.function.name === "web_search") {
      if (!query) throw new Error("web_search requires a query.");
      const res = await post("deepseek", key, "https://api.deepseek.com/v1/tools/search", { query, count: 8 });
      const results = ((await res.json()).results ?? []) as WebResult[];
      return {
        activity: { kind: "search", label: query, results: results.map((r) => ({ title: r.title ?? "", url: r.url ?? "" })), at },
        output: JSON.stringify(results.map((r) => ({ title: r.title, url: r.url, snippet: r.snippet ?? r.summary }))),
        pages: results.flatMap((r) => (r.url ? [{ url: r.url, text: r.snippet ?? "" }] : [])),
        usage: { ...NO_USAGE, searches: 1, costUsd: SEARCH_USD.deepseek },
      };
    }
    if (call.function.name === "web_fetch") {
      if (!isHttpUrl(url)) throw new Error("web_fetch requires a web URL.");
      const res = await post("deepseek", key, "https://api.deepseek.com/v1/tools/fetch", { url });
      const page = (await res.json()) as { title?: string; content?: string };
      const text = (page.content ?? "").slice(0, 40_000);
      return {
        activity: { kind: "fetch", label: url, at },
        output: `# ${page.title ?? url}\n\n${text}`,
        pages: [{ url, text }],
        usage: { ...NO_USAGE, costUsd: FETCH_USD },
      };
    }
    throw new Error(`Unknown tool ${call.function.name}`);
  } catch (err) {
    return {
      activity: call.function.name === "web_fetch" ? { kind: "fetch", label: url, at } : { kind: "search", label: query, at },
      output: `Error: ${err instanceof Error ? err.message : String(err)}`,
      pages: [],
      usage: NO_USAGE,
    };
  }
}

// ---------- requests ----------

function requestBody(provider: CompatProvider, model: string, messages: Message[], tools: boolean, effort: "low" | "high") {
  return {
    model,
    messages,
    thinking: { type: "enabled" },
    reasoning_effort: effort,
    ...(tools
      ? provider === "deepseek"
        ? { tools: DEEPSEEK_TOOLS }
        : {
            tools: [
              { type: "web_search", web_search: { enable: true, search_engine: "search-prime", search_result: true, count: 8 } },
            ],
          }
      : {}),
  };
}

/** Z.ai returns search results beside the reply, not as a tool call. */
const zaiSearch = (results: WebResult[], at: number): ToolActivity => ({
  kind: "search",
  label: "web search",
  results: results.slice(0, 8).map((r) => ({ title: r.title ?? "", url: r.link ?? "" })),
  at,
});

export async function streamCompatReply(provider: CompatProvider, a: ReplyArgs): Promise<ReplyResult> {
  const messages: Message[] = [{ role: "system", content: a.system }, ...a.history];
  const activity: ToolActivity[] = [];
  let usage = NO_USAGE;
  let thinkingLength = 0;
  let wroteText = false;

  for (let round = 0; round < MAX_ROUNDS; round++) {
    // A tool call in the last round would cost money without ever reaching the model.
    const tools = a.tools && round < MAX_ROUNDS - 1;
    const res = await post(provider, a.key, CHAT_URL[provider], {
      ...requestBody(provider, a.model, messages, tools, "high"),
      stream: true,
      ...(provider !== "zai" ? { stream_options: { include_usage: true } } : {}),
    });
    let content = "";
    let reasoning = "";
    let finish = "";
    const calls: ToolCall[] = [];
    type Chunk = {
      choices?: {
        delta?: {
          content?: string | null;
          reasoning_content?: string | null;
          tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
        };
        finish_reason?: string | null;
      }[];
      usage?: CompatUsage | null;
      web_search?: WebResult[];
    };
    for await (const chunk of readSse<Chunk>(res, LABEL[provider])) {
      if (chunk.usage) usage = addUsage(usage, toUsage(a.model, chunk.usage));
      if (chunk.web_search?.length) {
        activity.push(zaiSearch(chunk.web_search, thinkingLength));
        usage = addUsage(usage, { ...NO_USAGE, searches: 1, costUsd: SEARCH_USD[provider] });
        a.onActivity(activity);
      }
      const choice = chunk.choices?.[0];
      const d = choice?.delta;
      if (d?.reasoning_content) {
        reasoning += d.reasoning_content;
        thinkingLength += d.reasoning_content.length;
        a.onThinking(d.reasoning_content);
      }
      if (d?.content) {
        content += d.content;
        wroteText = true;
        a.onText(d.content);
      }
      for (const t of d?.tool_calls ?? []) {
        const c = (calls[t.index] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
        if (t.id) c.id = t.id;
        if (t.function?.name) c.function.name += t.function.name;
        if (t.function?.arguments) c.function.arguments += t.function.arguments;
      }
      if (choice?.finish_reason) finish = choice.finish_reason;
    }
    a.onUsage?.(usage);
    if (finish === "sensitive") return { usage, refused: !wroteText };
    if (finish !== "tool_calls" || provider !== "deepseek" || !calls.length) break;
    if (!tools) throw new UserError("DeepSeek requested more tools instead of answering.");

    // Run the searches and fetches, then let the model continue with their results.
    // DeepSeek needs its reasoning sent back within a tool-using turn.
    messages.push({ role: "assistant", content, reasoning_content: reasoning, tool_calls: calls });
    const runs = await Promise.all(calls.map((c) => runDeepSeekTool(a.key, c, thinkingLength)));
    runs.forEach((r, i) => {
      activity.push(r.activity);
      messages.push({ role: "tool", tool_call_id: calls[i].id, content: r.output });
      usage = addUsage(usage, r.usage);
    });
    a.onUsage?.(usage);
    a.onActivity(activity);
  }
  return { usage, refused: false };
}

interface CompletionBody {
  choices?: { message?: Message; finish_reason?: string }[];
  usage?: CompatUsage;
  web_search?: WebResult[];
}

export async function completeCompat(provider: CompatProvider, a: CompleteArgs): Promise<CompleteResult> {
  // Neither offers JSON Schema output, only JSON mode, so the schema goes in the prompt.
  const system = a.schema
    ? `${a.system}\n\nReply with only a JSON object matching this JSON Schema:\n${JSON.stringify(a.schema.schema)}`
    : a.system;
  const res = await post(provider, a.key, CHAT_URL[provider], {
    ...requestBody(provider, a.model, [{ role: "system", content: system }, { role: "user", content: a.user }], false, "low"),
    max_tokens: a.maxTokens,
    ...(a.schema ? { response_format: { type: "json_object" } } : {}),
  });
  const body = (await res.json()) as CompletionBody;
  const choice = body.choices?.[0];
  return {
    text: choice?.message?.content ?? "",
    usage: toUsage(a.model, body.usage),
    refused: choice?.finish_reason === "sensitive",
  };
}

export async function researchCompat(provider: "deepseek" | "zai", a: ResearchArgs): Promise<ResearchResult> {
  const messages: Message[] = [
    { role: "system", content: a.system },
    { role: "user", content: a.user },
  ];
  const retrievedUrls = new Set<string>();
  const citedText = new Map<string, string[]>();
  const cite = (url: string, text: string) => {
    retrievedUrls.add(url);
    if (text) citedText.set(url, [...(citedText.get(url) ?? []), text]);
  };
  let usage = NO_USAGE;
  let toolCalls = 0;

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const remaining = a.maxSearches - toolCalls;
    const tools = remaining > 0 && round < MAX_ROUNDS - 1;
    const res = await post(provider, a.key, CHAT_URL[provider], requestBody(provider, a.model, messages, tools, "low"));
    const body = (await res.json()) as CompletionBody;
    usage = addUsage(usage, toUsage(a.model, body.usage));
    if (body.web_search?.length) {
      usage = addUsage(usage, { ...NO_USAGE, searches: 1, costUsd: SEARCH_USD[provider] });
      for (const r of body.web_search) if (r.link) cite(r.link, r.content ?? "");
    }
    const msg = body.choices?.[0]?.message;
    if (!msg?.tool_calls?.length || provider !== "deepseek") return { text: msg?.content ?? "", retrievedUrls, citedText, usage };

    if (!tools) break;

    // DeepSeek can request several tools at once. Cap the batch before starting any requests,
    // but send a matching result for every call so the next round has a valid history.
    const calls = msg.tool_calls;
    messages.push({ role: "assistant", content: msg.content ?? "", reasoning_content: msg.reasoning_content, tool_calls: calls });
    const runs = await Promise.all(calls.slice(0, remaining).map((c) => runDeepSeekTool(a.key, c, 0)));
    toolCalls += runs.length;
    for (const [i, call] of calls.entries()) {
      const r = runs[i];
      messages.push({ role: "tool", tool_call_id: call.id, content: r?.output ?? "Tool limit reached. Answer with the results so far." });
      if (!r) continue;
      r.pages.forEach((p) => cite(p.url, p.text));
      usage = addUsage(usage, r.usage);
    }
  }
  throw new UserError(`${LABEL[provider]} kept searching without answering.`);
}
