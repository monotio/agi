/** The History position of a project with no commits. */
export const initialPlace = () => ({ version: null, next: undefined });

export function memoryStorage(initial: Record<string, string> = {}): Storage {
  const values = new Map(Object.entries(initial));
  return {
    get length() {
      return values.size;
    },
    clear() {
      values.clear();
    },
    getItem(key) {
      return values.get(key) ?? null;
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    removeItem(key) {
      values.delete(key);
    },
    setItem(key, value) {
      values.set(key, value);
    },
  };
}

/**
 * Install an in-memory localStorage whose keys appear in Object.keys(localStorage)
 * (needed where product code enumerates localStorage with Object.keys).
 */
export function installLocalStorage(t: { after(callback: () => void): void }): void {
  const storage = memoryStorage();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string): string | null => storage.getItem(key),
      setItem(key: string, value: string): void {
        storage.setItem(key, value);
        Object.defineProperty(this, key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value,
        });
      },
      removeItem(key: string): void {
        storage.removeItem(key);
        Reflect.deleteProperty(this, key);
      },
    },
  });
}
