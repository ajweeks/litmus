import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { INTERNAL_ERROR, UserError } from "../../lib/errors";
import { describeError } from "../../lib/llm";
import { HEARTBEAT_MS, ndjsonResponse } from "../../lib/ndjson";
import { ProviderError } from "../../lib/sse";

describe("ndjsonResponse", () => {
  it("sends a blank keep-alive line after a quiet spell, and stops once the stream ends", async () => {
    mock.timers.enable({ apis: ["setInterval", "Date"] });
    try {
      let finish!: () => void;
      const res = ndjsonResponse(async ({ send }) => {
        send({ type: "title", title: "t" });
        await new Promise<void>((r) => (finish = r));
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const next = async () => decoder.decode((await reader.read()).value);

      assert.equal(await next(), '{"type":"title","title":"t"}\n');
      mock.timers.tick(HEARTBEAT_MS - HEARTBEAT_MS / 5);
      mock.timers.tick(HEARTBEAT_MS / 5);
      assert.equal(await next(), "\n");

      finish();
      assert.equal(await next(), '{"type":"end"}\n');
      assert.equal((await reader.read()).done, true);
    } finally {
      mock.timers.reset();
    }
  });
});

describe("error messages", () => {
  const quietly = <T>(fn: () => T): T => {
    const log = mock.method(console, "error", () => {});
    try {
      return fn();
    } finally {
      log.mock.restore();
    }
  };

  it("shows messages written for the user and hides the rest", () => {
    assert.equal(describeError(new UserError("The verifier finished without a verdict.")), "The verifier finished without a verdict.");
    assert.equal(describeError(new ProviderError("OpenAI rejected the key.", 401)), "OpenAI rejected the key.");
    assert.equal(quietly(() => describeError(new Error("SQLITE_CORRUPT: database disk image is malformed (/srv/factcheck.db)"))), INTERNAL_ERROR);
    assert.equal(quietly(() => describeError(new TypeError("Cannot read properties of undefined (reading 'id')"))), INTERNAL_ERROR);
    assert.equal(quietly(() => describeError("a thrown string")), INTERNAL_ERROR);
  });

  it("logs what it hides, for the operator", () => {
    const log = mock.method(console, "error", () => {});
    try {
      describeError(new Error("no such table: claims"));
      assert.equal(log.mock.callCount(), 1);
      assert.match(String(log.mock.calls[0].arguments[1]), /no such table/);
    } finally {
      log.mock.restore();
    }
  });

  it("doesn't stream an unexpected exception's text to the browser", async () => {
    const log = mock.method(console, "error", () => {});
    try {
      const res = ndjsonResponse(async () => {
        throw new Error("SqliteError: UNIQUE constraint failed: claims.id");
      });
      const text = await res.text();
      assert.ok(!text.includes("Sqlite"), text);
      assert.ok(text.includes(JSON.stringify(INTERNAL_ERROR)), text);
      assert.equal(log.mock.callCount(), 1);
    } finally {
      log.mock.restore();
    }
  });
});
