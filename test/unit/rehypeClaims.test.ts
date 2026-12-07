import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Element, ElementContent, Root } from "hast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import { rehypeClaims, type HighlightTarget } from "../../lib/rehypeClaims";
import { locate } from "../../lib/text";

/** Render markdown the way the chat does and return the tree with claims highlighted. */
const render = (md: string, claims: HighlightTarget[]) => {
  const p = unified().use(remarkParse).use(remarkGfm).use(remarkRehype).use(rehypeClaims, { claims });
  return p.runSync(p.parse(md)) as Root;
};

/** Every <mark> for a claim, with the tag of the element it sits in. */
const marks = (tree: Root, id: string) => {
  const out: { parent: string; text: string }[] = [];
  const walk = (node: Root | Element) =>
    node.children.forEach((c: ElementContent | Root["children"][number]) => {
      if (c.type !== "element") return;
      if (c.tagName === "mark" && c.properties.dataClaimId === id)
        out.push({ parent: node.type === "element" ? node.tagName : "root", text: (c.children[0] as { value: string }).value });
      walk(c);
    });
  walk(tree);
  return out;
};

const TABLE = `| Filing status | Full | Partial | None |
|---|---|---|---|
| Married filing jointly | Under $242,000 | $242,000–$252,000 | $252,000+ |
| Married filing separately | — | $0–$10,000 | — |

The range is also not adjusted for inflation.`;

describe("rehypeClaims", () => {
  it("highlights a claim quoted from a table row, inside the cells only", () => {
    const quote = "Married filing separately | — | $0–$10,000 | —";
    // The server places it in the raw markdown, pipes and all.
    assert.ok(locate(TABLE, quote));
    const found = marks(render(TABLE, [{ id: "a", quote, status: "misleading" }]), "a");
    assert.deepEqual(found.map((m) => m.text), ["Married filing separately", "—", "$0–$10,000", "—"]);
    assert.ok(found.every((m) => m.parent === "td"), "no <mark> between cells");
  });

  it("still highlights ordinary text and every claim in the answer", () => {
    const claims = [
      { id: "row", quote: "Married filing jointly | Under $242,000 | $242,000–$252,000 | $252,000+", status: "partially_supported" },
      { id: "text", quote: "The range is also not adjusted for inflation", status: "misleading" },
    ];
    const tree = render(TABLE, claims);
    assert.equal(marks(tree, "row").length, 4);
    assert.deepEqual(marks(tree, "text"), [{ parent: "p", text: "The range is also not adjusted for inflation" }]);
  });
});
