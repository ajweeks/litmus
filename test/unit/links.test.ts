import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTracking, withTextFragment } from "../../lib/links";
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
