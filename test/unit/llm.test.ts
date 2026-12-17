import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyText } from "../../lib/factcheck";
import { Llm } from "../../lib/llm";
import { researchCompat, streamCompatReply } from "../../lib/llm/compat";
import { errorDetail, ProviderError, readSse } from "../../lib/sse";

describe("Anthropic request isolation", () => {
  it("uses the browser key and provider endpoint even if the host configures a different SDK client", async (t) => {
    const env = {
      ANTHROPIC_BASE_URL: "https://proxy.example",
      ANTHROPIC_CUSTOM_HEADERS: "Authorization: Bearer server\nX-API-Key: server\nX-Proxy-Token: server",
      ANTHROPIC_LOG: "debug",
    };
    for (const [name, value] of Object.entries(env)) {
      const previous = process.env[name];
      process.env[name] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      });
    }
    const client = new Llm({ anthropic: "browser" }).anthropic();
    const { url, req } = await client.buildRequest({ method: "post", path: "/v1/messages" });
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    const headers = new Headers(req.headers);
    assert.equal(headers.get("authorization"), "Bearer browser");
    assert.equal(headers.has("x-api-key"), false);
    assert.equal(headers.has("x-proxy-token"), false);
    assert.notEqual(client.logLevel, "debug");
  });
});

const search = (id: string) => ({
  id, type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: id }) },
});
const deepseek = { key: "test", model: "deepseek-v4-pro", system: "Check." };

describe("DeepSeek tool limits", () => {
  it("skips the paid verdict formatting call when research returns no text", async (t) => {
    const calls = t.mock.method(globalThis, "fetch", async () =>
      Response.json({ choices: [{ message: { content: "  " } }] }),
    );
    await assert.rejects(verifyText({
      llm: new Llm({ deepseek: "test" }), model: deepseek.model, claim: "Claim", quote: "Quote", context: "",
    }), /declined/);
    assert.equal(calls.mock.callCount(), 1);
  });

  it("spends only the remaining verifier budget on a parallel batch and answers every call id", async (t) => {
    const queries: string[] = [];
    let round = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (url.endsWith("/tools/search")) {
        queries.push(body.query);
        return Response.json({ results: [{ url: "https://example.org/" + body.query }] });
      }
      round++;
      if (round === 3) {
        assert.equal(body.tools, undefined);
        assert.deepEqual(body.messages.filter((m: { role: string }) => m.role === "tool").map((m: { tool_call_id: string }) => m.tool_call_id), ["1", "2", "3"]);
        return Response.json({ choices: [{ message: { content: "Verdict" } }] });
      }
      const calls = round === 1 ? [search("1")] : [search("2"), search("3")];
      return Response.json({ choices: [{ message: { tool_calls: calls } }] });
    });
    const result = await researchCompat("deepseek", { ...deepseek, user: "Check", maxSearches: 2 });
    assert.deepEqual(queries, ["1", "2"]);
    assert.equal(result.usage.searches, 2);
    assert.equal(result.retrievedUrls.size, 2);
    assert.equal(result.text, "Verdict");
  });

  it("returns malformed arguments to the model as errors without calling or billing tools", async (t) => {
    const calls = [
      { ...search("1"), function: { name: "web_search", arguments: "null" } },
      { ...search("2"), function: { name: "web_fetch", arguments: '{"url":123}' } },
      { ...search("3"), function: { name: "web_search", arguments: "{" } },
    ];
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      requests.push(url);
      const body = JSON.parse(String(init.body));
      if (body.tools) return Response.json({ choices: [{ message: { tool_calls: calls } }] });
      return Response.json({ choices: [{ message: { content: "Verdict" } }] });
    });
    const result = await researchCompat("deepseek", { ...deepseek, user: "Check", maxSearches: 3 });
    assert.equal(result.usage.searches, 0);
    assert.equal(result.usage.costUsd, 0);
    assert.equal(result.retrievedUrls.size, 0);
    assert.equal(requests.length, 2);
    assert.equal(result.text, "Verdict");
  });

  it("reserves the last chat round for the answer instead of paying for unused searches", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/tools/search")) {
        calls++;
        return Response.json({ results: [] });
      }
      const tools = JSON.parse(String(init.body)).tools;
      const choice = tools
        ? { delta: { tool_calls: [{ ...search("q"), index: 0 }] }, finish_reason: "tool_calls" }
        : { delta: { content: "Answer" }, finish_reason: "stop" };
      return new Response("data: " + JSON.stringify({ choices: [choice] }) + "\n\n");
    });
    let text = "";
    const { usage } = await streamCompatReply("deepseek", {
      ...deepseek, tools: true, history: [{ role: "user", content: "Question" }],
      onText: (delta) => { text += delta; }, onThinking() {}, onActivity() {},
    });
    assert.equal(text, "Answer");
    assert.equal(usage.searches, calls);
    assert.ok(calls > 0);
  });
});

describe("provider streams", () => {
  for (const data of ["[DONE]", '{"error":"failed"}', '{"text":"hello"}']) {
    it("cancels the upstream stream when reading stops at " + data, async () => {
      let cancelled = false;
      const response = new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode("data: " + data + "\n\n")); },
        cancel() { cancelled = true; },
      }));
      const read = async () => {
        for await (const event of readSse(response, "Test")) {
          assert.deepEqual(event, { text: "hello" });
          break;
        }
      };
      if (data.includes("error")) await assert.rejects(read(), ProviderError);
      else await read();
      assert.equal(cancelled, true);
      assert.equal(response.body?.locked, false);
    });
  }

  it("handles a null error body without replacing the provider error with a TypeError", () => {
    assert.equal(errorDetail("null"), "");
  });
});
