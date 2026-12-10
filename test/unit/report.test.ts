import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { useTempDb } from "../helpers";

useTempDb();
import { POST } from "../../app/api/report/route";
import { listReports } from "../../lib/db";

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new Request("http://localhost/api/report", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "TestBrowser/1.0", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

describe("POST /api/report", () => {
  it("validates before storing anything", async () => {
    assert.equal((await post("{broken")).status, 400);
    assert.equal((await post({ message: "" })).status, 400);
    assert.equal((await post({ message: "x".repeat(2001) })).status, 400);
    assert.equal((await post({ message: "hi", email: "not an email" })).status, 400);
    assert.equal((await post({ message: "hi", email: "a@b.c<script>" })).status, 400);
    assert.equal((await post({ kind: "complaint", message: "hi" })).status, 400);
    assert.equal(listReports().length, 0);
  });

  it("keeps bug reports and suggestions without email set up, newest first", async () => {
    delete process.env.SMTP_URL;
    delete process.env.REPORT_TO;
    process.env.TRUST_PROXY = "1";
    try {
      assert.equal((await post({ message: "The button does nothing." }, { "cf-connecting-ip": "203.0.113.5" })).status, 200);
      const suggestion = { kind: "suggestion", message: "Let me export a chat.", email: "me@example.com" };
      assert.equal((await post(suggestion, { "cf-connecting-ip": "203.0.113.6" })).status, 200);
      const [newest, oldest] = listReports();
      assert.deepEqual(
        { kind: newest.kind, message: newest.message, email: newest.email, userAgent: newest.userAgent },
        { kind: "suggestion", message: "Let me export a chat.", email: "me@example.com", userAgent: "TestBrowser/1.0" },
      );
      assert.equal(oldest.kind, "bug", "a report without a kind is a bug report");
      assert.equal(oldest.email, null);
    } finally {
      delete process.env.TRUST_PROXY;
    }
  });

  it("takes one report a minute from each sender", async () => {
    process.env.TRUST_PROXY = "1";
    try {
      const from = { "cf-connecting-ip": "203.0.113.7" };
      assert.equal((await post({ message: "first" }, from)).status, 200);
      const again = await post({ message: "second" }, from);
      assert.equal(again.status, 429);
      assert.match((await again.json()).error, /one report a minute/);
      assert.equal((await post({ message: "someone else" }, { "cf-connecting-ip": "203.0.113.8" })).status, 200);
    } finally {
      delete process.env.TRUST_PROXY;
    }
  });
});
