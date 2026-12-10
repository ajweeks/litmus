import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { resolver, transport } from "../../lib/safeFetch";
import { verifyQuote } from "../../lib/sources";

describe("verifyQuote", () => {
  const realTransport = transport.fetch;
  const realLookup = resolver.lookup;
  let fetched: string[];
  beforeEach(() => {
    fetched = [];
    resolver.lookup = async () => ["93.184.216.34"];
    transport.fetch = async (url) => {
      fetched.push(url.toString());
      await new Promise((r) => setTimeout(r, 20));
      return new Response("<html><body><p>The bridge opened to traffic in <b>1932</b>.</p></body></html>", {
        headers: { "content-type": "text/html" },
      });
    };
  });
  afterEach(() => {
    transport.fetch = realTransport;
    resolver.lookup = realLookup;
  });

  it("confirms a quote against the page when the search snippet lacks it", async () => {
    const r = await verifyQuote("https://bridge.example/a", "opened to traffic in 1932", ["Some other snippet."]);
    assert.deepEqual(r, { quote: "opened to traffic in 1932", verified: true, page: null });
  });

  it("falls back to the search snippet, unverified, when the page lacks the quote", async () => {
    const r = await verifyQuote("https://bridge.example/b", "closed in 1950", ["The bridge carries a road."]);
    assert.deepEqual(r, { quote: "The bridge carries a road.", verified: false, page: null });
  });

  it("reads a page once when several claims cite it at the same time", async () => {
    const url = "https://bridge.example/c";
    const results = await Promise.all([
      verifyQuote(url, "opened to traffic", []),
      verifyQuote(url, "in 1932", []),
      verifyQuote(url, "The bridge opened", []),
    ]);
    assert.ok(results.every((r) => r.verified));
    assert.deepEqual(fetched, [url]);
    await verifyQuote(url, "opened", []);
    assert.deepEqual(fetched, [url], "later checks use the cache");
  });
});
