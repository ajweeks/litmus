import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { LookupOptions } from "node:dns";
import { isPrivateAddress, publicOnlyLookup, readUpTo, resolver, safeFetchText, transport, urlProblem } from "../../lib/safeFetch";

describe("isPrivateAddress", () => {
  it("flags loopback, RFC1918, link-local, metadata and reserved ranges", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "224.0.0.1", "255.255.255.255"])
      assert.ok(isPrivateAddress(ip), ip);
  });
  it("passes public addresses", () => {
    for (const ip of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700::1111"]) assert.ok(!isPrivateAddress(ip), ip);
  });
  it("handles IPv6 loopback, unique-local, link-local and mapped IPv4", () => {
    for (const ip of ["::1", "::", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1"])
      assert.ok(isPrivateAddress(ip), ip);
    assert.ok(!isPrivateAddress("::ffff:8.8.8.8"));
  });
  it("treats non-addresses as unsafe", () => {
    assert.ok(isPrivateAddress("not-an-ip"));
  });
});

describe("urlProblem", () => {
  it("only allows plain http(s) to public-looking hosts", () => {
    assert.equal(urlProblem(new URL("https://example.com/a")), null);
    assert.ok(urlProblem(new URL("ftp://example.com/")));
    assert.ok(urlProblem(new URL("file:///etc/passwd")));
    assert.ok(urlProblem(new URL("http://user:pw@example.com/")));
    assert.ok(urlProblem(new URL("http://localhost:3000/")));
    assert.ok(urlProblem(new URL("http://db.internal/")));
    assert.ok(urlProblem(new URL("http://127.0.0.1/")));
    assert.ok(urlProblem(new URL("http://[::1]/")));
    assert.ok(urlProblem(new URL("http://169.254.169.254/latest/meta-data/")));
  });
});

describe("safeFetchText", () => {
  const realTransport = transport.fetch;
  const realLookup = resolver.lookup;
  afterEach(() => {
    transport.fetch = realTransport;
    resolver.lookup = realLookup;
  });

  // These use the real HTTP client: the lookup refuses before any socket opens, so they stay offline.
  it("refuses, when connecting, a host that resolves to a private address", async () => {
    resolver.lookup = async () => ["10.0.0.5"];
    await assert.rejects(safeFetchText("https://evil.example/"), /private/);
  });

  it("refuses a host with any private address among public ones", async () => {
    resolver.lookup = async () => ["93.184.216.34", "127.0.0.1"];
    await assert.rejects(safeFetchText("https://evil.example/"), /private/);
  });

  it("follows redirects with the same check on every hop", async () => {
    resolver.lookup = async (host) => (host === "public.example" ? ["93.184.216.34"] : ["127.0.0.1"]);
    const seen: string[] = [];
    transport.fetch = async (url, init) => {
      seen.push(url.toString());
      if (url.hostname !== "public.example") return realTransport(url, init);
      if (url.pathname === "/a") return new Response(null, { status: 302, headers: { location: "/b" } });
      return new Response(null, { status: 302, headers: { location: "http://intranet.example/" } });
    };
    await assert.rejects(safeFetchText("https://public.example/a"), /private/);
    assert.deepEqual(seen, ["https://public.example/a", "https://public.example/b", "http://intranet.example/"]);
  });

  it("doesn't send a redirect to a private address literal anywhere", async () => {
    const seen: string[] = [];
    transport.fetch = async (url) => {
      seen.push(url.toString());
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    };
    await assert.rejects(safeFetchText("https://public.example/"), /private address/);
    assert.deepEqual(seen, ["https://public.example/"]);
  });

  it("returns the body, cut at the byte limit", async () => {
    transport.fetch = async () => new Response("abcdefghij", { headers: { "content-type": "text/plain" } });
    const r = await safeFetchText("https://public.example/", { maxBytes: 4 });
    assert.equal(r.text, "abcd");
    assert.equal(r.contentType, "text/plain");
  });

  it("gives up after too many redirects", async () => {
    transport.fetch = async () => new Response(null, { status: 301, headers: { location: "/again" } });
    await assert.rejects(safeFetchText("https://public.example/"), /redirects/);
  });
});

describe("publicOnlyLookup", () => {
  const realLookup = resolver.lookup;
  afterEach(() => {
    resolver.lookup = realLookup;
  });
  const lookup = (options: LookupOptions) =>
    new Promise<{ err: Error | null; address: unknown; family?: number }>((resolve) =>
      publicOnlyLookup("site.example", options, (err, address, family) => resolve({ err, address, family })),
    );

  it("hands the socket only vetted addresses, in the shape it asked for", async () => {
    resolver.lookup = async () => ["93.184.216.34", "2606:2800:220:1::1"];
    assert.deepEqual(await lookup({}), { err: null, address: "93.184.216.34", family: 4 });
    assert.deepEqual((await lookup({ all: true })).address, [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1::1", family: 6 },
    ]);
    assert.deepEqual((await lookup({ all: true, family: 6 })).address, [{ address: "2606:2800:220:1::1", family: 6 }]);
  });

  it("fails the connection when the name now resolves privately (DNS rebinding)", async () => {
    resolver.lookup = async () => ["192.168.1.1"];
    assert.match((await lookup({ all: true })).err?.message ?? "", /private/);
  });

  it("fails when no address of the wanted family exists", async () => {
    resolver.lookup = async () => ["93.184.216.34"];
    assert.match((await lookup({ family: 6 })).err?.message ?? "", /resolve/);
  });
});

describe("readUpTo", () => {
  it("stops reading a long stream at the limit", async () => {
    const chunks = ["12345", "67890", "abcde"];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
        c.close();
      },
    });
    assert.equal(await readUpTo(new Response(body), 7), "1234567");
    assert.equal(await readUpTo(new Response("short"), 100), "short");
  });
});
