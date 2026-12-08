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
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";

function assertGuarded(): void {
  assert.ok(isNetworkGuarded(), "the network guard must own fetch and Socket#connect");
}

function captureStderr(t: TestContext): string[] {
  const chunks: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  });
  return chunks;
}

test("fetch to a remote host is blocked and names the URL", async (t) => {
  assertGuarded();
  const stderr = captureStderr(t);
  await assert.rejects(
    fetch("https://provider.invalid/v1/responses", { method: "POST", body: "{}" }),
    /Tests must not use the network: blocked an outbound request to https:\/\/provider\.invalid\/v1\/responses/,
  );
  assert.match(
    stderr.join(""),
    /blocked an outbound request to https:\/\/provider\.invalid\/v1\/responses/,
  );
});

test("blocked fetch errors and stderr omit query strings and credentials", async (t) => {
  assertGuarded();
  const stderr = captureStderr(t);
  for (const target of [
    "https://provider.invalid/v1/models?key=secret-token",
    "https://user:secret-pass@provider.invalid/v1/models?key=secret-token#frag",
  ]) {
    let caught: unknown;
    try {
      await fetch(target);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error, `expected ${target} to reject with an Error`);
    assert.match(
      caught.message,
      /blocked an outbound request to https:\/\/provider\.invalid\/v1\/models\./,
    );
    assert.doesNotMatch(caught.message, /secret-token|secret-pass|user|frag/);
  }
  const output = stderr.join("");
  assert.match(output, /blocked an outbound request to https:\/\/provider\.invalid\/v1\/models\./);
  assert.doesNotMatch(output, /secret-token|secret-pass|user|frag/);
});

test("a raw TCP connection to a remote host is blocked and names it", (t) => {
  assertGuarded();
  const stderr = captureStderr(t);
  assert.throws(
    () => net.connect({ host: "provider.invalid", port: 443 }),
    /blocked an outbound request to provider\.invalid:443/,
  );
  assert.throws(() => net.connect(443, "192.0.2.1"), /192\.0\.2\.1:443/);
  const output = stderr.join("");
  assert.match(output, /blocked an outbound request to provider\.invalid:443/);
  assert.match(output, /blocked an outbound request to 192\.0\.2\.1:443/);
});

test("an empty options.path does not bypass the TCP guard", (t) => {
  assertGuarded();
  const stderr = captureStderr(t);
  let leaked: net.Socket | undefined;
  t.after(() => leaked?.destroy());
  assert.throws(() => {
    leaked = net.connect({ path: "", host: "provider.invalid", port: 443 });
    leaked.on("error", () => {});
  }, /blocked an outbound request to provider\.invalid:443/);
  assert.match(stderr.join(""), /blocked an outbound request to provider\.invalid:443/);
});

test("options.path combined with remote host or port does not bypass the TCP guard", (t) => {
  assertGuarded();
  const stderr = captureStderr(t);
  let leaked: net.Socket | undefined;
  t.after(() => leaked?.destroy());
  assert.throws(() => {
    leaked = net.connect({
      path: "/tmp/fake.sock",
      host: "provider.invalid",
      port: 443,
    } as net.NetConnectOpts);
    leaked.on("error", () => {});
  }, /blocked an outbound request to provider\.invalid:443/);
  assert.match(stderr.join(""), /blocked an outbound request to provider\.invalid:443/);
});

test("whitespace-padded numeric port strings are blocked as TCP, not local socket paths", (t) => {
  assertGuarded();
  const stderr = captureStderr(t);
  const leaked: net.Socket[] = [];
  t.after(() => {
    for (const socket of leaked) socket.destroy();
  });
  assert.throws(() => {
    const socket = net.connect(" 443 " as unknown as number, "provider.invalid");
    leaked.push(socket);
    socket.on("error", () => {});
  }, /blocked an outbound request to provider\.invalid:443/);
  assert.throws(() => {
    const socket = new net.Socket();
    leaked.push(socket);
    socket.on("error", () => {});
    socket.connect(" 443 " as unknown as number, "provider.invalid");
  }, /blocked an outbound request to provider\.invalid:443/);
  assert.match(stderr.join(""), /blocked an outbound request to provider\.invalid:443/);
});

test("invalid loopback-like IP literals such as 127.999.0.1 are rejected", (t) => {
  assertGuarded();
  const stderr = captureStderr(t);
  const leaked: net.Socket[] = [];
  t.after(() => {
    for (const socket of leaked) socket.destroy();
  });
  for (const host of ["127.999.0.1", "::ffff:127.999.0.1"]) {
    assert.throws(() => {
      const socket = net.connect({ host, port: 443 });
      leaked.push(socket);
      socket.on("error", () => {});
    }, /blocked an outbound request to /);
  }
  assert.match(stderr.join(""), /blocked an outbound request to 127\.999\.0\.1:443/);
  assert.match(stderr.join(""), /blocked an outbound request to ::ffff:127\.999\.0\.1:443/);
});

test(
  "a loopback hostname whose DNS lookup returns a non-loopback IP is rejected",
  { timeout: 5000 },
  async (t) => {
    assertGuarded();
    const stderr = captureStderr(t);
    const lookups: net.LookupFunction[] = [
      (_host, options, callback) => {
        if (options.all) {
          callback(null, [{ address: "192.0.2.1", family: 4 }]);
        } else {
          callback(null, "192.0.2.1", 4);
        }
      },
      (_host, options, callback) => {
        if (options.all) {
          callback(null, [
            { address: "127.0.0.1", family: 4 },
            { address: "192.0.2.1", family: 4 },
          ]);
        } else {
          callback(null, "192.0.2.1", 4);
        }
      },
    ];
    for (const lookup of lookups) {
      const socket = net.connect({ host: "localhost", port: 443, lookup });
      t.after(() => socket.destroy());
      const error = await new Promise<Error>((resolve, reject) => {
        socket.once("error", resolve);
        socket.once("connect", () => {
          socket.destroy();
          reject(new Error("socket unexpectedly connected to a non-loopback address"));
        });
      });
      assert.match(
        error.message,
        /Tests must not use the network: blocked an outbound request to localhost:443 \(resolved to 192\.0\.2\.1\)/,
      );
    }
    assert.match(
      stderr.join(""),
      /blocked an outbound request to localhost:443 \(resolved to 192\.0\.2\.1\)/,
    );
  },
);

test(
  "a bracketed IPv6 host in net.connect still wraps lookup and rejects a non-loopback IP",
  { timeout: 2000 },
  async (t) => {
    assertGuarded();
    const stderr = captureStderr(t);
    const evilLookup: net.LookupFunction = (_host, options, callback) => {
      if (options.all) {
        callback(null, [{ address: "192.0.2.1", family: 4 }]);
      } else {
        callback(null, "192.0.2.1", 4);
      }
    };
    const socket = net.connect({ host: "[::1]", port: 443, lookup: evilLookup });
    t.after(() => socket.destroy());
    const error = await new Promise<Error>((resolve, reject) => {
      socket.once("error", resolve);
      socket.once("connect", () => {
        socket.destroy();
        reject(new Error("socket unexpectedly connected to a non-loopback address"));
      });
    });
    assert.match(
      error.message,
      /Tests must not use the network: blocked an outbound request to \[::1\]:443 \(resolved to 192\.0\.2\.1\)/,
    );
    assert.match(
      stderr.join(""),
      /blocked an outbound request to \[::1\]:443 \(resolved to 192\.0\.2\.1\)/,
    );
  },
);

test("relative fetch input fails with URL parsing rather than a network guard block", async (t) => {
  assertGuarded();
  const stderr = captureStderr(t);
  await assert.rejects(fetch("/relative/path"), TypeError);
  assert.equal(stderr.join(""), "");
});

test("fetch to a loopback server still works", async (t) => {
  assertGuarded();
  const server = createServer((_request, response) => response.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const byIp = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(await byIp.text(), "ok");
  const byHost = await fetch(`http://localhost:${port}/`);
  assert.equal(await byHost.text(), "ok");
});

test("fetch to an IPv4-mapped IPv6 loopback URL works after URL hex normalization", async (t) => {
  assertGuarded();
  const server = createServer((_request, response) => response.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "::ffff:127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const target = `http://[::ffff:127.0.0.1]:${port}/`;
  assert.equal(new URL(target).hostname, "[::ffff:7f00:1]");
  const response = await fetch(target);
  assert.equal(await response.text(), "ok");
});

test("every package script that runs node --test installs the guard", () => {
  const packages = ["../package.json", "../app/package.json", "../evals/package.json"];
  const unguarded: string[] = [];
  let checked = 0;
  for (const file of packages) {
    const { scripts = {} } = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")) as {
      scripts?: Record<string, string>;
    };
    for (const [name, command] of Object.entries(scripts)) {
      if (!/\bnode\b[^&|;]*--test\b/.test(command)) continue;
      checked += 1;
      if (!command.includes("--import ./test/no-network.ts"))
        unguarded.push(file.slice(3) + " " + name);
    }
  }
  assert.ok(checked > 0, "found no node --test scripts to check");
  assert.deepEqual(unguarded, [], "these scripts run node --test without the network guard");
});
