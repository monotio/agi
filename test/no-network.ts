/**
 * Test-wide network guard, preloaded with `node --import` by every
 * `node --test` script in package.json (engine, app, eval replay, mutation).
 *
 * Tests never reach the internet. Any outbound request to a host that is
 * not loopback fails loudly with an error naming the destination, so a test
 * that forgot to mock its transport fails offline instead of quietly calling
 * a real service (api.openai.com, api.anthropic.com, ...).
 *
 * Two layers, so nothing slips past:
 * - `globalThis.fetch` checks the URL before any request starts. Tests that
 *   `t.mock.method(globalThis, "fetch", ...)` replace this guard for their
 *   own duration and restore it afterwards.
 * - `net.Socket.prototype.connect` checks every TCP/TLS connection, which
 *   covers node:http, node:https, node:tls and undici as well.
 *
 * Loopback (localhost, 127.0.0.0/8, ::1) and local sockets/pipes stay open
 * for in-process fixture servers.
 */
import net from "node:net";

function isLoopbackHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name) ||
    /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)
  );
}

function blocked(destination: string): Error {
  const message =
    `Tests must not use the network: blocked an outbound request to ${destination}. ` +
    "Give the code under test a fake transport (for example a mocked fetch) instead.";
  // Also written to stderr, so an attempt stays visible even when the code
  // under test catches the error and the test still passes.
  process.stderr.write(`${message}\n`);
  return new Error(message);
}

const LOCAL_PROTOCOLS = new Set(["data:", "blob:", "file:"]);

function parseFetchUrl(input: string | URL | Request): URL | null {
  if (input instanceof URL) return input;
  const raw = input instanceof Request ? input.url : String(input);
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function safeDestination(url: URL): string {
  if (url.origin !== "null") return `${url.origin}${url.pathname}`;
  return url.host
    ? `${url.protocol}//${url.host}${url.pathname}`
    : `${url.protocol}${url.pathname}`;
}

const realFetch = globalThis.fetch;
const guardedFetch = async function guardedFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const url = parseFetchUrl(input);
  if (url !== null && !LOCAL_PROTOCOLS.has(url.protocol) && !isLoopbackHost(url.hostname)) {
    throw blocked(safeDestination(url));
  }
  return realFetch(input, init);
};
globalThis.fetch = guardedFetch;

/**
 * The remote host a `Socket#connect` call would dial, or undefined when it
 * stays on this machine. Handles every call form: (options), (port, host),
 * (path) and the pre-normalized array `net.connect`/`tls.connect` pass in.
 */
function remoteDestination(args: readonly unknown[]): string | undefined {
  const first: unknown = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  if (typeof first === "object" && first !== null) {
    const options = first as { path?: unknown; host?: unknown; port?: unknown };
    if (typeof options.path === "string" && options.path.length > 0) return undefined;
    const host = typeof options.host === "string" ? options.host : "localhost";
    return isLoopbackHost(host) ? undefined : `${host}:${String(options.port)}`;
  }
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    const host = typeof args[1] === "string" ? args[1] : "localhost";
    return isLoopbackHost(host) ? undefined : `${host}:${String(first)}`;
  }
  // A non-numeric string is a local socket or pipe path.
  return undefined;
}

const realConnect = net.Socket.prototype.connect;
const guardedConnect = function guardedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
  const destination = remoteDestination(args);
  if (destination !== undefined) throw blocked(destination);
  return Reflect.apply(realConnect, this, args) as net.Socket;
} as typeof realConnect;
net.Socket.prototype.connect = guardedConnect;

/**
 * Whether this guard currently owns `fetch` and `Socket#connect`. A test that
 * makes real-looking requests checks this first, so it fails before any
 * request when the guard is missing or has been replaced.
 */
export function isNetworkGuarded(): boolean {
  return globalThis.fetch === guardedFetch && net.Socket.prototype.connect === guardedConnect;
}
