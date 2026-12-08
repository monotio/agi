/**
 * Pure, zero-dependency lazy async singleton loader.
 *
 * Coalesces concurrent callers onto the same in-flight Promise, caches fulfilled
 * values for subsequent callers (including `void` / `undefined`), and clears the
 * in-flight slot on rejection so a transient load failure never poisons retries.
 */
export interface LazySingleton<T> {
  /** Return the cached value or coalesce onto the single in-flight load. */
  load(): Promise<T>;
  /** Return the fulfilled value synchronously, or undefined before fulfillment. */
  peek(): T | undefined;
  /** Return the currently in-flight promise, or undefined when idle or settled. */
  pending(): Promise<T> | undefined;
  /** Clear any cached value or in-flight load so a future load starts fresh. */
  reset(): void;
}

export function createLazySingleton<T>(factory: () => Promise<T>): LazySingleton<T> {
  let value: T | undefined;
  let hasValue = false;
  let inFlight: Promise<T> | undefined;
  let generation = 0;

  function load(): Promise<T> {
    if (hasValue) return Promise.resolve(value as T);
    if (inFlight !== undefined) return inFlight;
    const currentGeneration = ++generation;
    let raw: Promise<T>;
    try {
      raw = factory();
    } catch (error: unknown) {
      return Promise.reject(error);
    }
    const task = raw.then(
      (resolved) => {
        if (generation === currentGeneration) {
          value = resolved;
          hasValue = true;
          inFlight = undefined;
        }
        return resolved;
      },
      (error: unknown) => {
        if (generation === currentGeneration) inFlight = undefined;
        throw error;
      },
    );
    if (generation === currentGeneration) inFlight = task;
    return task;
  }

  function peek(): T | undefined {
    return hasValue ? value : undefined;
  }

  function pending(): Promise<T> | undefined {
    return inFlight;
  }

  function reset(): void {
    generation++;
    hasValue = false;
    value = undefined;
    inFlight = undefined;
  }

  return { load, peek, pending, reset };
}
