import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import playwright from "../playwright.config.ts";
import { DEADLINES } from "../../test/deadlines.ts";

const app = fileURLToPath(new URL("..", import.meta.url));

/** How Playwright ends its server: the configured signal, or its default. */
function stopSignal(): NodeJS.Signals {
  const { webServer } = playwright;
  assert.ok(webServer && !Array.isArray(webServer));
  return webServer.gracefulShutdown?.signal ?? "SIGKILL";
}

test(
  "a browser run leaves no dependency cache behind for its port",
  { timeout: DEADLINES.childProcessTest },
  async (t) => {
    const probe = createServer().listen(0);
    await once(probe, "listening");
    const { port } = probe.address() as AddressInfo;
    probe.close();
    await once(probe, "close");

    const cache = join(app, "node_modules/.vite-test", String(port));
    const vite = fileURLToPath(new URL("../../bin/vite.js", import.meta.resolve("vite")));
    const server = spawn(process.execPath, [vite, "--mode", "test", "--port", String(port)], {
      cwd: app,
      env: { ...process.env, AGI_E2E_NO_WATCH: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    t.after(() => server.kill("SIGKILL"));
    let output = "";
    server.stdout.on("data", (chunk) => (output += String(chunk)));
    server.stderr.on("data", (chunk) => (output += String(chunk)));
    const exited = once(server, "exit");

    // The first bundled dependencies mean the server has a cache to lose.
    while (!existsSync(join(cache, "deps", "_metadata.json"))) {
      assert.equal(server.exitCode, null, output);
      await delay(50); // wall-clock: another process writes the file
    }
    server.kill(stopSignal());
    await exited;
    assert.equal(existsSync(cache), false, output);
  },
);
