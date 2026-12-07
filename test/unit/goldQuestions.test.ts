import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { questionsByReply } from "../../eval/gold/questions";

const msg = (id: string, role: "user" | "assistant", content: string, kind: "normal" | "corrections" | "correction_request" = "normal") => ({ id, role, kind, content });

describe("questionsByReply", () => {
  it("gives each reply the user's messages so far, in order, with follow-ups marked", () => {
    const q = questionsByReply([
      msg("u1", "user", "How tall is the Eiffel Tower?"),
      msg("a1", "assistant", "330 m."),
      msg("u2", "user", "and when was it finished?"),
      msg("a2", "assistant", "1889."),
    ]);
    assert.equal(q.get("a1"), "How tall is the Eiffel Tower?");
    assert.equal(q.get("a2"), "How tall is the Eiffel Tower?\n\nFollow-up: and when was it finished?");
  });

  it("skips correction messages and replies with no question before them", () => {
    const q = questionsByReply([
      msg("a0", "assistant", "Hello."),
      msg("u1", "user", "Who discovered penicillin?"),
      msg("a1", "assistant", "Fleming."),
      msg("c1", "user", "<fact_check_results>…", "corrections"),
      msg("a2", "assistant", "Correction: …"),
    ]);
    assert.equal(q.has("a0"), false);
    assert.equal(q.get("a2"), "Who discovered penicillin?");
  });
});
