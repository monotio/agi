/** Named exclusive locks with callback acquisition, matching browser lifetime semantics. */
export function installWebLocksFixture(): void {
  const tails = new Map<string, Promise<unknown>>();
  const pending = new Set<{ name: string }>();
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        async query() {
          return { held: [...tails.keys()].map((name) => ({ name })), pending: [...pending] };
        },
        request(name: string, options: unknown, callback?: (lock: object | null) => unknown) {
          const run = typeof options === "function" ? (options as typeof callback) : callback;
          if ((options as { ifAvailable?: boolean })?.ifAvailable && tails.has(name))
            return Promise.resolve(run!(null));
          const { signal } = options as { signal?: AbortSignal };
          const request = { name };
          pending.add(request);
          signal?.addEventListener("abort", () => pending.delete(request));
          const next = (tails.get(name) ?? Promise.resolve())
            .catch(() => {})
            .then(() => {
              pending.delete(request);
              signal?.throwIfAborted();
              return run!({ name });
            });
          tails.set(name, next);
          void next
            .finally(() => {
              if (tails.get(name) === next) tails.delete(name);
            })
            .catch(() => {});
          return next;
        },
      },
    },
  });
}
