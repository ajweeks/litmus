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

  it("doesn't verify a quote found only in a script or comment cut off by the page limit", async () => {
    for (const [i, tag] of ["<script>", "<!--"].entries()) {
      transport.fetch = async () => new Response("<p>Bridge facts.</p>" + tag + "Hidden text", {
        headers: { "content-type": "text/html" },
      });
      const hit = await verifyQuote("https://bridge.example/truncated/" + i, "Hidden text", []);
      assert.equal(hit.verified, false);
    }
  });

  it("keeps literal angle brackets in plain text", async () => {
    transport.fetch = async () => new Response("1 < 2 and 3 > 2", { headers: { "content-type": "text/plain" } });
    assert.equal((await verifyQuote("https://bridge.example/plain", "1 < 2 and 3 > 2", [])).verified, true);
  });

  it("can still verify text after a bad numeric HTML entity or an empty SVG", async () => {
    transport.fetch = async () => new Response("<p>Bad entity: &#99999999;</p><svg/><p>Opened in &#x31;932</p>", {
      headers: { "content-type": "text/html" },
    });
    assert.equal((await verifyQuote("https://bridge.example/entities", "Opened in 1932", [])).verified, true);
  });

  it("retries unavailable pages and refreshes old evidence on a long-running server", async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    let reads = 0;
    transport.fetch = async () => {
      reads++;
      if (reads === 1) return new Response(null, { status: 503 });
      return new Response(reads === 2 ? "Original wording" : "Changed wording");
    };
    const check = (quote: string) => verifyQuote("https://bridge.example/changing", quote, []);
    assert.equal((await check("Original wording")).verified, false);
    now += 60_000;
    assert.equal((await check("Original wording")).verified, true);
    assert.equal((await check("Changed wording")).verified, false);
    now += 10 * 60_000;
    assert.equal((await check("Changed wording")).verified, true);
    assert.equal((await check("Original wording")).verified, false);
    assert.equal(reads, 3);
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
