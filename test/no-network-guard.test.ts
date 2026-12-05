/**
 * The network guard (test/no-network.ts): outbound requests fail loudly and
 * name the destination, loopback stays open.
 *
 * This file installs the guard itself, so it stays offline however it is
 * launched, including the single-file command without `--import`. Every test
 * checks the guard owns `fetch` and `Socket#connect` before it makes a
 * request, and the destinations are reserved names and addresses that never
 * resolve or route (`.invalid`, RFC 6761; 192.0.2.0/24 TEST-NET-1, RFC 5737).
 */
import { isNetworkGuarded } from "./no-network.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

function assertGuarded(): void {
  assert.ok(isNetworkGuarded(), "the network guard must own fetch and Socket#connect");
}

test("fetch to a remote host is blocked and names the URL", async () => {
  assertGuarded();
  await assert.rejects(
    fetch("https://provider.invalid/v1/responses", { method: "POST", body: "{}" }),
    /Tests must not use the network: blocked an outbound request to https:\/\/provider\.invalid\/v1\/responses/,
  );
});

test("a raw TCP connection to a remote host is blocked and names it", () => {
  assertGuarded();
  assert.throws(
    () => net.connect({ host: "provider.invalid", port: 443 }),
    /blocked an outbound request to provider\.invalid:443/,
  );
  assert.throws(() => net.connect(443, "192.0.2.1"), /192\.0\.2\.1:443/);
});

test("fetch to a loopback server still works", async (t) => {
  assertGuarded();
  const server = createServer((_request, response) => response.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(await response.text(), "ok");
});
