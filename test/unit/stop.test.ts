import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { describeError } from "../../lib/llm";
import { providerFetch, readSse } from "../../lib/sse";
import { runStoppable, stopChats, stopSignal, StoppedError } from "../../lib/stop";
import { POST as stopRoute } from "../../app/api/stop/route";

const CHAT = "chat_0123456789abcdef";
const OTHER = "chat_fedcba9876543210";

// A local server that streams one SSE event and then holds the response open, like a model mid-answer.
let server: Server;
let url = "";
before(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"n":1}\n\n');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

describe("stopping a chat's work", () => {
  it("gives work a signal only inside runStoppable", async () => {
    assert.equal(stopSignal(), undefined);
    await runStoppable(CHAT, async () => assert.ok(stopSignal()));
    assert.equal(stopChats([CHAT]), 0, "nothing is left registered once the work ends");
  });

  it("aborts a provider stream mid-answer and reports it as stopped", async () => {
    const seen: unknown[] = [];
    const work = runStoppable(CHAT, async () => {
      const res = await providerFetch("Test", url, { method: "POST" });
      for await (const event of readSse(res, "Test")) {
        seen.push(event);
        // Stop once the first event is in, as the Stop button would mid-reply.
        setImmediate(() => stopChats([CHAT]));
      }
    });
    await assert.rejects(work, StoppedError);
    assert.deepEqual(seen, [{ n: 1 }]);
    assert.equal(describeError(new StoppedError()), "Stopped.");
  });

  it("refuses a call that starts after the stop", async () => {
    await assert.rejects(
      runStoppable(CHAT, async () => {
        stopChats([CHAT]);
        await providerFetch("Test", url, { method: "POST" });
      }),
      StoppedError,
    );
  });

  it("leaves other chats running", async () => {
    let otherAborted: boolean | undefined;
    await runStoppable(OTHER, async () => {
      await runStoppable(CHAT, async () => {
        stopChats([CHAT]);
      });
      otherAborted = stopSignal()?.aborted;
    });
    assert.equal(otherAborted, false);
  });
});

describe("POST /api/stop", () => {
  const post = (body: unknown) =>
    stopRoute(new Request("http://localhost/api/stop", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));

  it("stops the named chats and says how many requests it stopped", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let aborted = false;
    const work = runStoppable(CHAT, async () => {
      stopSignal()!.addEventListener("abort", () => {
        aborted = true;
        release();
      });
      await held;
    });
    const res = await post({ chatIds: [CHAT, OTHER] });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { stopped: 1 });
    await work;
    assert.ok(aborted);
  });

  it("rejects anything but a short list of chat ids", async () => {
    assert.equal((await post({})).status, 400);
    assert.equal((await post({ chatIds: ["../etc"] })).status, 400);
    assert.equal((await post({ chatIds: Array(51).fill(CHAT) })).status, 400);
  });
});
