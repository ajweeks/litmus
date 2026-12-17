import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { authHeaders, stopChats, streamChat, streamCheck } from "../../lib/client";
import { DEFAULT_SETTINGS, type StreamEvent } from "../../lib/types";

const body = {
  chat: { id: "chat_123", title: "Test", createdAt: 1, updatedAt: 1 },
  messages: [],
  settings: DEFAULT_SETTINGS,
};

describe("browser event streams", () => {
  it("reports a dropped reply while retaining the text that arrived", async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response('{"type":"text","delta":"Hello"}\n{"type":"tex'));
    const events: StreamEvent[] = [];
    await assert.rejects(streamChat({ ...body, content: "Hi" }, (e) => events.push(e)), /connection closed/i);
    assert.deepEqual(events, [{ type: "text", delta: "Hello" }]);
  });

  it("does not mistake a heartbeat for a completed check", async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response("\n"));
    await assert.rejects(streamCheck({ ...body, messageId: "answer_1", reextract: true }, () => {}), /connection closed/i);
  });

  it("accepts a complete stream even if the last line lacks a newline", async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response('\n{"type":"title","title":"Test"}\n{"type":"end"}'));
    const events: StreamEvent[] = [];
    await streamChat({ ...body, content: "Hi" }, (e) => events.push(e));
    assert.deepEqual(events, [{ type: "title", title: "Test" }, { type: "end" }]);
  });
});

describe("provider keys sent to the server", () => {
  it("only sends keys needed for each operation and honours disabled keys", async (t) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else Reflect.deleteProperty(globalThis, "localStorage");
    });
    const keys = { anthropic: "a", openai: "b", google: "c", typesafe: "d", openrouter: "e" };
    const storage = new Map([["factcheck.keys", JSON.stringify(keys)]]);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: (key: string) => storage.get(key) ?? null },
    });

    assert.deepEqual(authHeaders(), Object.fromEntries(Object.entries(keys).map(([p, key]) => [`x-key-${p}`, key])));
    const sent: Record<string, string>[] = [];
    t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = [...new Headers(init?.headers)].filter(([k]) => k.startsWith("x-key-"));
      sent.push(Object.fromEntries(headers));
      return new Response('{"type":"end"}\n');
    });

    const settings = { ...DEFAULT_SETTINGS, mainModel: "gpt-6-astra", checkerModel: "gemini-3.8-flash", triageModel: "jev-latest" };
    const check = { ...body, settings, messageId: "answer_1" };
    await streamChat({ ...body, settings, content: "Hi" }, () => {});
    await streamCheck({ ...check, reextract: true }, () => {});
    await streamCheck({ ...check, reextract: false }, () => {});
    await stopChats([body.chat.id]);
    assert.deepEqual(sent, [
      { "x-key-openai": "b", "x-key-google": "c", "x-key-typesafe": "d" },
      { "x-key-google": "c", "x-key-typesafe": "d" },
      { "x-key-google": "c" },
      {},
    ]);

    const routed = { ...DEFAULT_SETTINGS, triageModel: "~typesafe/jev-latest" };
    assert.deepEqual(authHeaders(routed, "chat"), { "x-key-anthropic": "a", "x-key-openrouter": "e" });
    assert.deepEqual(authHeaders({ ...routed, contribute: true }, "chat"), { "x-key-anthropic": "a" });
    assert.deepEqual(authHeaders({ ...routed, disabledKeys: ["openrouter"] }, "chat"), { "x-key-anthropic": "a" });
    // Another tab can have switched a provider off since this tab loaded.
    storage.set("factcheck.settings", JSON.stringify({ disabledKeys: ["anthropic"] }));
    assert.deepEqual(authHeaders(routed, "chat"), { "x-key-openrouter": "e" });
  });
});
