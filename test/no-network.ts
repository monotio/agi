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
import dns from "node:dns";
import net from "node:net";

function parseIpv6Groups(address: string): number[] | null {
  const doubleColon = address.indexOf("::");
  const headText = doubleColon === -1 ? address : address.slice(0, doubleColon);
  const tailText = doubleColon === -1 ? "" : address.slice(doubleColon + 2);
  const expand = (part: string): number[] => {
    if (part === "") return [];
    const groups: number[] = [];
    for (const token of part.split(":")) {
      if (token.includes(".")) {
        const [a = 0, b = 0, c = 0, d = 0] = token.split(".").map((octet) => Number(octet));
        groups.push((a << 8) | b, (c << 8) | d);
      } else {
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };
  const head = expand(headText);
  const tail = expand(tailText);
  if (doubleColon === -1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

function isLoopbackAddress(raw: string): boolean {
  const name = raw.toLowerCase();
  const version = net.isIP(name);
  if (version === 4) return name.startsWith("127.");
  if (version !== 6) return false;
  const groups = parseIpv6Groups(name);
  if (groups === null) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (g0 !== 0 || g1 !== 0 || g2 !== 0 || g3 !== 0 || g4 !== 0) return false;
  // ::1
  if (g5 === 0 && g6 === 0 && g7 === 1) return true;
  // ::ffff:127.0.0.0/104 (dotted or URL-normalized hex ::ffff:7f00:0..::ffff:7fff:ffff)
  return g5 === 0xffff && g6 !== undefined && g6 >> 8 === 0x7f;
}

function isLoopbackHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return name === "localhost" || name.endsWith(".localhost") || isLoopbackAddress(name);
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

const LOCAL_PROTOCOLS: Record<string, true> = {
  "data:": true,
  "blob:": true,
  "file:": true,
};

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
  if (
    url !== null &&
    !Object.hasOwn(LOCAL_PROTOCOLS, url.protocol) &&
    !isLoopbackHost(url.hostname)
  ) {
    throw blocked(safeDestination(url));
  }
  return realFetch(input, init);
};
globalThis.fetch = guardedFetch;

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;
type LookupFn = (hostname: string, options: dns.LookupOptions, callback: LookupCallback) => void;
type ConnectOptions = Record<string, unknown> & {
  path?: unknown;
  host?: unknown;
  port?: unknown;
  lookup?: unknown;
};

function isNumericPort(value: unknown): boolean {
  return (
    typeof value === "number" ||
    (typeof value === "string" && value.trim().length > 0 && Number(value) >= 0)
  );
}

function wrapLookup(baseLookup: LookupFn, port: string): LookupFn {
  return function guardedLookup(hostname, options, callback) {
    baseLookup(hostname, options, (err, address, family) => {
      if (err) {
        callback(err, address, family);
        return;
      }
      if (Array.isArray(address)) {
        const remote = address.find((entry) => !isLoopbackAddress(entry.address));
        if (remote !== undefined) {
          callback(blocked(`${hostname}:${port} (resolved to ${remote.address})`), []);
          return;
        }
        callback(null, address);
        return;
      }
      if (!isLoopbackAddress(address)) {
        callback(blocked(`${hostname}:${port} (resolved to ${address})`), "", family);
        return;
      }
      callback(null, address, family);
    });
  };
}

/**
 * Validates a `Socket#connect` call and wraps DNS lookup for loopback
 * hostnames so resolution cannot redirect a connection off-machine. Handles
 * every call form: (options), (port, host), (path) and the pre-normalized
 * array `net.connect`/`tls.connect` pass in.
 */
function prepareConnectArgs(args: readonly unknown[]): readonly unknown[] {
  const normalized = Array.isArray(args[0]) ? (args[0] as readonly unknown[]) : undefined;
  const first: unknown = normalized ? normalized[0] : args[0];
  if (typeof first === "object" && first !== null) {
    const options = first as ConnectOptions;
    if (
      typeof options.path === "string" &&
      options.path.length > 0 &&
      options.port === undefined &&
      options.host === undefined
    ) {
      return args;
    }
    const host = typeof options.host === "string" ? options.host : "localhost";
    const port = String(options.port).trim();
    if (!isLoopbackHost(host)) throw blocked(`${host}:${port}`);
    if (net.isIP(host) !== 0 && isLoopbackAddress(host)) return args;
    const baseLookup =
      typeof options.lookup === "function"
        ? (options.lookup as LookupFn)
        : (dns.lookup as unknown as LookupFn);
    const wrapped: ConnectOptions = { ...options, lookup: wrapLookup(baseLookup, port) };
    const callback = normalized ? normalized[1] : args[1];
    return typeof callback === "function" ? [wrapped, callback] : [wrapped];
  }
  if (isNumericPort(first)) {
    const host = typeof args[1] === "string" ? args[1] : "localhost";
    const port = String(first).trim();
    if (!isLoopbackHost(host)) throw blocked(`${host}:${port}`);
    if (net.isIP(host) !== 0 && isLoopbackAddress(host)) return args;
    const wrapped: ConnectOptions = {
      port: first,
      host,
      lookup: wrapLookup(dns.lookup as unknown as LookupFn, port),
    };
    const callback = typeof args[1] === "function" ? args[1] : args[2];
    return typeof callback === "function" ? [wrapped, callback] : [wrapped];
  }
  // A non-numeric string is a local socket or pipe path.
  return args;
}

const realConnect = net.Socket.prototype.connect;
const guardedConnect = function guardedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
  const checkedArgs = prepareConnectArgs(args);
  return Reflect.apply(realConnect, this, checkedArgs) as net.Socket;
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
