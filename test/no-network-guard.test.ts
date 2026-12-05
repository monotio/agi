/**
 * The network guard (test/no-network.ts) is preloaded for every test run:
 * outbound requests fail loudly and name the destination, loopback stays open.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

test("fetch to a remote host is blocked and names the URL", async () => {
  await assert.rejects(
    fetch("https://api.openai.com/v1/responses", { method: "POST", body: "{}" }),
    /Tests must not use the network: blocked an outbound request to https:\/\/api\.openai\.com\/v1\/responses/,
  );
});

test("a raw TCP connection to a remote host is blocked and names it", () => {
  assert.throws(
    () => net.connect({ host: "api.anthropic.com", port: 443 }),
    /blocked an outbound request to api\.anthropic\.com:443/,
  );
  assert.throws(() => net.connect(443, "example.com"), /example\.com:443/);
});

test("fetch to a loopback server still works", async (t) => {
  const server = createServer((_request, response) => response.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(await response.text(), "ok");
});
