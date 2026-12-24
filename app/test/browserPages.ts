/**
 * One browser with several pages, in one process and on one virtual clock.
 *
 * Every page runs its own copy of the app's modules, so nothing but browser storage, locks and
 * messages connects two pages. Timers, storage transactions and messages all wait on the clock,
 * and a seed decides how long each takes, so one seed always replays one order of events.
 */
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";

const PAGES = Symbol.for("agi.test.pages");
const GLOBALS = [
  "localStorage",
  "indexedDB",
  "navigator",
  "BroadcastChannel",
  "window",
  "document",
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
  "setTimeout",
  "clearTimeout",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "crypto",
  "Date",
] as const;
const copies: Record<string, object> = ((globalThis as Record<symbol, unknown>)[PAGES] =
  {}) as never;

registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    const copy = context.parentURL && new URL(context.parentURL).searchParams.get("page");
    return copy && resolved.url.startsWith("file:") && !resolved.url.includes("/node_modules/")
      ? { ...resolved, url: `${resolved.url.split("?")[0]}?page=${copy}` }
      : resolved;
  },
  load(url, context, next) {
    const loaded = next(url, context);
    const copy = url.startsWith("file:") && new URL(url).searchParams.get("page");
    if (!copy || loaded.source == null) return loaded;
    const own = `const { ${GLOBALS.join(", ")} } = globalThis[Symbol.for("agi.test.pages")][${copy}]; `;
    return { ...loaded, source: own + new TextDecoder().decode(loaded.source as Uint8Array) };
  },
});

/** A small seeded generator (mulberry32). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

/** What outlives a page: IndexedDB rows and localStorage values. */
export interface Profile {
  readonly rows: Map<IDBValidKey, unknown>;
  readonly values: Map<string, string>;
  readonly database: FixtureDatabase;
}
function createProfile(): Profile {
  const rows = installIndexedDbFixture();
  const { result } = globalThis.indexedDB.open("page") as unknown as { result: FixtureDatabase };
  return { rows, values: new Map(), database: result };
}

interface Job {
  readonly at: number;
  readonly order: number;
  readonly run: () => void;
}
interface FixtureDatabase {
  transaction(stores: string, mode: IDBTransactionMode): FixtureTransaction;
}
interface FixtureTransaction {
  gate?: Promise<void>;
  oncomplete: (() => void) | null;
  abort(): void;
}

export type Refusal = "database" | "values" | "both";

export function createBrowser(seed: number) {
  let random = seededRandom(seed);
  let now = 0;
  let order = 0;
  let jobs: Job[] = [];
  const profile = createProfile();
  const storeRow = profile.rows.set.bind(profile.rows);
  profile.rows.set = (key, value) => {
    if (refuses("database")) throw new DOMException("Test disk full", "QuotaExceededError");
    return storeRow(key, value);
  };
  installWebLocksFixture();
  const locks = globalThis.navigator.locks;
  let refusal: { kind: Refusal; until: number } | undefined;

  const after = (ms: number, run: () => void): Job => {
    const job = { at: now + Math.max(0, ms), order: ++order, run };
    jobs.push(job);
    return job;
  };
  const settle = async () => {
    for (let turn = 0; turn < 3; turn++) await new Promise((done) => setImmediate(done));
  };
  /** Run everything due in the next `ms`, one event at a time. */
  async function advance(ms: number, eachEvent?: () => void): Promise<void> {
    const end = now + ms;
    await settle();
    for (;;) {
      const due = jobs
        .filter(({ at }) => at <= end)
        .sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (!due) break;
      jobs = jobs.filter((job) => job !== due);
      now = Math.max(now, due.at);
      due.run();
      await settle();
      eachEvent?.();
    }
    now = end;
  }
  function refuses(kind: "database" | "values"): boolean {
    return refusal !== undefined && now < refusal.until && ["both", kind].includes(refusal.kind);
  }

  interface OpenPage {
    readonly store: Profile;
    readonly gone: PromiseWithResolvers<void>;
    readonly transactions: Set<FixtureTransaction>;
    alive: boolean;
  }
  interface PageChannel {
    readonly name: string;
    /** Only pages on the same profile hear each other. */
    readonly store: () => Profile | undefined;
    readonly target: EventTarget;
  }
  const channels = new Set<PageChannel>();
  /** Each profile has locks of its own, as another person's browser does. */
  const scopes = new WeakMap<Profile, number>();
  let lastScope = 0;
  const scopeOf = (store: Profile | undefined): string => {
    if (!store) return "none";
    if (!scopes.has(store)) scopes.set(store, ++lastScope);
    return String(scopes.get(store));
  };
  const splitScope = (name: string): [string, string] => {
    const end = name.indexOf("/");
    return [name.slice(0, end), name.slice(end + 1)];
  };

  /** One copy of the app's modules. It shows one page at a time. */
  function createPage(copy: number) {
    let page: OpenPage | undefined;
    const windowTarget = new EventTarget();
    const documentTarget = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const live = () => (page?.alive ? page : undefined);
    const values = () => live()?.store.values;
    const localStorage = {
      get length() {
        return values()?.size ?? 0;
      },
      clear: () => values()?.clear(),
      key: (index: number) => [...(values()?.keys() ?? [])][index] ?? null,
      getItem: (key: string) => values()?.get(key) ?? null,
      setItem(key: string, value: string) {
        if (live() && refuses("values"))
          throw new DOMException("Test storage full", "QuotaExceededError");
        values()?.set(key, String(value));
      },
      removeItem(key: string) {
        values()?.delete(key);
      },
    };
    const timer = (run: () => void, ms = 0) => {
      const owner = live();
      return owner === undefined
        ? undefined
        : after(ms, () => {
            if (owner.alive) run();
          });
    };
    const clearTimer = (job: unknown) => {
      jobs = jobs.filter((entry) => entry !== job);
    };
    const wait = (owner: OpenPage, ms: number) =>
      new Promise<void>((resolve) => {
        after(ms, resolve);
        void owner.gone.promise.then(resolve);
      });
    /** The app keeps one database handle for as long as its modules live, so it asks each time. */
    const database = {
      objectStoreNames: { contains: () => true },
      onversionchange: null,
      close() {},
      transaction(stores: string, mode: IDBTransactionMode) {
        const owner = live();
        if (!owner) throw new DOMException("This page is closed", "InvalidStateError");
        const transaction = owner.store.database.transaction(stores, mode);
        transaction.gate = Promise.all([transaction.gate, wait(owner, 1 + random() * 60)]).then(
          () => {},
        );
        owner.transactions.add(transaction);
        let completed: (() => void) | null = null;
        Object.defineProperty(transaction, "oncomplete", {
          configurable: true,
          set(run: (() => void) | null) {
            completed = run;
          },
          get: () => () => {
            owner.transactions.delete(transaction);
            // The rows are stored now. The page hears of it a moment later; once it is gone,
            // hearing it only lets its waiting promises end.
            const heard = wait(owner, random() * 20);
            void heard.then(() => completed?.());
          },
        });
        return transaction;
      },
    };
    function openDatabase() {
      const request = { result: database, error: null } as Record<string, unknown>;
      after(random() * 10, () => (request["onsuccess"] as (() => void) | undefined)?.());
      return request;
    }
    class Channel {
      readonly #entry: PageChannel;
      constructor(name: string) {
        this.#entry = { name, store: () => live()?.store, target: new EventTarget() };
        channels.add(this.#entry);
      }
      postMessage(data: unknown) {
        const from = this.#entry;
        const store = from.store();
        if (!store) return;
        const message = structuredClone(data);
        for (const other of channels)
          if (other !== from && other.name === from.name)
            after(1 + random() * 30, () => {
              if (other.store() !== store) return;
              other.target.dispatchEvent(Object.assign(new Event("message"), { data: message }));
            });
      }
      addEventListener(type: string, listener: EventListener) {
        this.#entry.target.addEventListener(type, listener);
      }
      removeEventListener(type: string, listener: EventListener) {
        this.#entry.target.removeEventListener(type, listener);
      }
      close() {
        channels.delete(this.#entry);
      }
    }
    class PageDate extends Date {
      constructor(...input: [] | [number]) {
        super(...((input.length ? input : [PageDate.now()]) as [number]));
      }
      static override now() {
        return 1_700_000_000_000 + Math.round(now);
      }
    }
    copies[copy] = {
      localStorage,
      indexedDB: { open: openDatabase },
      navigator: {
        locks: {
          async query() {
            const { held = [], pending = [] } = await locks.query();
            const own = (list: LockInfo[]) =>
              list.flatMap((lock) => {
                const [scope, name] = splitScope(lock.name!);
                return scope === scopeOf(live()?.store) ? [{ ...lock, name }] : [];
              });
            return { held: own(held), pending: own(pending) };
          },
          request(name: string, options: unknown, callback?: (lock: unknown) => unknown) {
            const run = (typeof options === "function" ? options : callback) as (
              lock: unknown,
            ) => unknown;
            const owner = live();
            return locks.request(
              `${scopeOf(owner?.store)}/${name}`,
              typeof options === "function" ? {} : (options as LockOptions),
              (lock) => (owner?.alive ? Promise.race([run(lock), owner.gone.promise]) : undefined),
            );
          },
        },
      },
      BroadcastChannel: Channel,
      window: windowTarget,
      document: documentTarget,
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
      dispatchEvent: windowTarget.dispatchEvent.bind(windowTarget),
      setTimeout: timer,
      clearTimeout: clearTimer,
      requestAnimationFrame: (run: () => void) => timer(run, 16),
      cancelAnimationFrame: clearTimer,
      crypto: {
        subtle: {
          digest: async (_algorithm: string, data: ArrayBuffer) =>
            new Uint8Array(createHash("sha256").update(new Uint8Array(data)).digest()).buffer,
        },
        randomUUID: () => {
          const hex = Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16));
          return [8, 4, 4, 4, 12].map((length) => hex.splice(0, length).join("")).join("-");
        },
      },
      Date: PageDate,
    };
    return {
      load: <T>(path: string): Promise<T> =>
        import(new URL(`../src/${path}?page=${copy}`, import.meta.url).href) as Promise<T>,
      get alive() {
        return live() !== undefined;
      },
      /** Show a page on `store`, the browser's own profile unless another is given. */
      start(store = profile): void {
        page = {
          store,
          gone: Promise.withResolvers<void>(),
          transactions: new Set(),
          alive: true,
        };
      },
      /** Hide the page as closing a tab does: its last chance to write. */
      hide(): void {
        documentTarget.visibilityState = "hidden";
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        windowTarget.dispatchEvent(new Event("pagehide"));
        documentTarget.visibilityState = "visible";
      },
      /** Whether leaving now would ask the person first. */
      asksBeforeLeaving(): boolean {
        const event = new Event("beforeunload", { cancelable: true });
        windowTarget.dispatchEvent(event);
        return event.defaultPrevented;
      },
      /** The page is gone: nothing it still does reaches storage, and its locks fall free. */
      stop(): void {
        if (!page) return;
        page.alive = false;
        for (const transaction of page.transactions) transaction.abort();
        page.gone.resolve();
      },
    };
  }

  return {
    profile,
    createPage,
    advance,
    settle,
    after,
    random: () => random(),
    get now() {
      return now;
    },
    /** Refuse writes for `ms`: the database, localStorage or both. */
    refuseWrites(kind: Refusal, ms: number): void {
      refusal = { kind, until: now + ms };
    },
    acceptWrites(): void {
      refusal = undefined;
    },
    /** A copy of what storage holds at this moment. */
    snapshot(): Profile {
      const copy = createProfile();
      for (const [key, value] of profile.rows) copy.rows.set(key, value);
      for (const [key, value] of profile.values) copy.values.set(key, value);
      return copy;
    },
    /** Begin again with empty storage and another seed, once no page is open. */
    async reset(nextSeed: number): Promise<void> {
      while (jobs.length) await advance(60_000);
      random = seededRandom(nextSeed);
      now = order = 0;
      refusal = undefined;
      profile.rows.clear();
      profile.values.clear();
    },
  };
}
export type Browser = ReturnType<typeof createBrowser>;
export type BrowserPage = ReturnType<Browser["createPage"]>;
