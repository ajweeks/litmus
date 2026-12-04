import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { HEARTBEAT_MS, ndjsonResponse } from "../../lib/ndjson";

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
