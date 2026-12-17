import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answerSources, sourceKey, stripTracking, urlsInText, withTextFragment } from "../../lib/links";
import { parseVerdict } from "../../lib/factcheck";

describe("stripTracking", () => {
  it("removes utm parameters and keeps the rest", () => {
    assert.equal(stripTracking("https://a.example/p?utm_source=openai"), "https://a.example/p");
    assert.equal(stripTracking("https://a.example/p?id=3&utm_source=openai&UTM_Medium=x#s"), "https://a.example/p?id=3#s");
  });

  it("leaves other URLs untouched", () => {
    for (const u of ["https://a.example/p?q=a%20b", "https://a.example/?utmost=1", "javascript:alert(1)", "not a url"])
      assert.equal(stripTracking(u), u);
  });

  it("is applied to verdict sources and to links built from saved ones", () => {
    const v = parseVerdict({ verdict: "supported", sources: [{ url: "https://a.example/1?utm_source=openai", title: "a", quote: "", stance: "supports" }] });
    assert.equal(v.sources[0].url, "https://a.example/1");
    assert.equal(withTextFragment("https://a.example/1?utm_source=openai", "hello"), "https://a.example/1#:~:text=hello");
  });
});

describe("answer sources", () => {
  it("treats the same page as one source however it's written", () => {
    const k = sourceKey("https://example.org/eiffel");
    for (const u of [
      "http://www.example.org/eiffel/",
      "https://example.org/eiffel#history",
      "https://m.example.org/eiffel?utm_source=openai",
      "https://EXAMPLE.org/eiffel",
    ])
      assert.equal(sourceKey(u), k, u);
    assert.notEqual(sourceKey("https://example.org/eiffel-tower"), k);
    assert.notEqual(sourceKey("https://example.org/eiffel?page=2"), k);
    assert.equal(sourceKey("https://a.example/p?b=2&a=1"), sourceKey("https://a.example/p?a=1&b=2"));
  });

  it("finds links written in text, without trailing punctuation", () => {
    const text =
      "See [the record](https://a.example/r?id=1) and https://b.example/page. Also <https://c.example/x>, " +
      "(https://d.example/y) and https://en.wikipedia.org/wiki/Bridge_(structure). Not javascript:alert(1) or ftp://e.example.";
    assert.deepEqual(urlsInText(text), [
      "https://a.example/r?id=1",
      "https://b.example/page",
      "https://c.example/x",
      "https://d.example/y",
      "https://en.wikipedia.org/wiki/Bridge_(structure)",
    ]);
  });

  it("combines citations, fetched pages and links, each page once, cited first", () => {
    const got = answerSources({
      content: "As [the site](https://www.a.example/p/) says, and https://c.example/q.",
      cited: ["https://b.example/1?utm_source=openai", "https://a.example/p", "not a url", "javascript:alert(1)"],
      fetched: ["https://a.example/p#top", "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc", "web page"],
    });
    assert.deepEqual(got, ["https://b.example/1", "https://a.example/p", "https://c.example/q"]);
  });

  it("keeps a bounded number", () => {
    const many = Array.from({ length: 100 }, (_, i) => `https://a.example/${i}`);
    assert.deepEqual(urlsInText([many[0], many[0], many[1]].join(" ")), many.slice(0, 2));
    function* citations() {
      yield* many.slice(0, 40);
      assert.fail("should stop reading after 40 distinct pages");
    }
    assert.deepEqual(answerSources({ cited: citations() }), many.slice(0, 40));
  });
});
