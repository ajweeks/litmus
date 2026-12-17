import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { clearAll, deleteChat, getChat, startReply } from "../../lib/chatStore";
import type { ChatMessage } from "../../lib/types";

const chat = { id: "chat_123", title: "Test", createdAt: 1, updatedAt: 1 };
const answer: ChatMessage = {
  id: "answer_1",
  chatId: chat.id,
  role: "assistant",
  kind: "normal",
  content: "The full answer",
  model: "test",
  createdAt: 2,
  checkSummary: null,
};

describe("streaming replies", () => {
  afterEach(clearAll);

  it("keeps the Retry flag when extraction fails before the final answer arrives", () => {
    const { update, patchMessage } = startReply(chat, 2);
    update((d) => ({ ...d, messages: [{ ...answer, content: "The" }] }));
    patchMessage(answer.id, () => ({ checkFailed: true }));
    patchMessage(answer.id, () => answer);
    assert.deepEqual(getChat(chat.id)?.messages, [{ ...answer, checkFailed: true }]);
  });

  it("ignores late text, titles and cleanup after a chat was deleted", () => {
    const { update, patchMessage } = startReply(chat, 2);
    assert.ok(getChat(chat.id));
    deleteChat(chat.id);
    patchMessage(answer.id, () => answer);
    update((d) => ({ ...d, chat: { ...d.chat, title: "Late title" } }));
    assert.equal(getChat(chat.id), undefined);
  });

  it("keeps the history empty when cleared during a stream", async () => {
    const { update } = startReply(chat, 2);
    await clearAll();
    update((d) => ({ ...d, messages: [answer] }));
    assert.equal(getChat(chat.id), undefined);
  });
});
