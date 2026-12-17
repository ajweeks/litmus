import assert from "node:assert/strict";
import { it } from "node:test";
import { authHeaders, clearLocalData, saveKeys, saveSettings } from "../../lib/client";
import { clearAll, getChat, load, startReply } from "../../lib/chatStore";
import { storageWarning } from "../../lib/storageWarnings";
import { DEFAULT_SETTINGS } from "../../lib/types";

it("keeps failed key edits in this tab and reports failed removal without exposing the key", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const values = new Map<string, string>();
  let blocked = true;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => values.get(k) ?? null,
      setItem(k: string, v: string) {
        if (blocked) throw new Error("Quota exceeded");
        values.set(k, v);
      },
      removeItem(k: string) {
        if (blocked) throw new Error("Denied");
        values.delete(k);
      },
    },
  });
  saveKeys({ anthropic: "secret" });
  assert.equal(authHeaders()["x-key-anthropic"], "secret");
  assert.match(storageWarning(), /Keys and settings/);
  assert.doesNotMatch(storageWarning(), /secret/);
  blocked = false;
  saveSettings(DEFAULT_SETTINGS);
  assert.ok(storageWarning(), "saving settings cannot clear a key failure");
  saveKeys({ anthropic: "secret" });
  assert.equal(storageWarning(), "");
  blocked = true;
  assert.equal(await clearLocalData({ chats: false }), false);
  assert.deepEqual(authHeaders(), {});
  blocked = false;
  assert.equal(await clearLocalData({ chats: false }), true);
  assert.equal(storageWarning(), "");
});

it("warns on failed history reads and aborted transactions, then clears the warning on recovery", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "indexedDB", previous);
    else Reflect.deleteProperty(globalThis, "indexedDB");
  });
  let abort = true;
  const written: string[] = [];
  const database = {
    transaction() {
      const tx = {
        onabort() {}, oncomplete() {},
        objectStore: () => ({
          getAll: () => ({ result: [] }),
          put: (d: { chat: { id: string } }) => written.push(d.chat.id),
          clear() {},
        }),
      };
      queueMicrotask(() => abort ? tx.onabort() : tx.oncomplete());
      return tx;
    },
  };
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      open() {
        const request = { result: database, onsuccess() {} };
        queueMicrotask(() => request.onsuccess());
        return request;
      },
    },
  });
  await load();
  assert.match(storageWarning(), /load saved chats/);
  await clearAll();
  assert.match(storageWarning(), /erase saved chats/);
  abort = false;
  await clearAll();
  assert.equal(storageWarning(), "");

  const chat = { id: "first", title: "Test", createdAt: 1, updatedAt: 1 };
  abort = true;
  startReply(chat, 1);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.match(storageWarning(), /couldn't be saved/);
  assert.ok(getChat(chat.id));
  abort = false;
  startReply({ ...chat, id: "second" }, 2);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.deepEqual(written, ["first", "first", "second"]);
  assert.equal(storageWarning(), "");
});
