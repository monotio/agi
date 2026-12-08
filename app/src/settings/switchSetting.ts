import { readonly, ref } from "vue";

type SwitchStorage = Pick<Storage, "getItem" | "setItem">;

function resolveStorage(storage: SwitchStorage | undefined): SwitchStorage | undefined {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** Read a stored on/off choice; `defaultOn` when storage is unavailable or holds no choice. */
export function readSwitch(
  storage: Pick<Storage, "getItem"> | undefined,
  key: string,
  defaultOn: boolean,
): boolean {
  try {
    const value = (storage ?? globalThis.localStorage)?.getItem(key);
    return value === "on" || (value !== "off" && defaultOn);
  } catch {
    return defaultOn;
  }
}

/**
 * An on/off Settings choice that survives a reload. A choice made in another
 * tab arrives through the `storage` event, so both tabs follow it.
 */
export function createSwitchSetting(
  storage: SwitchStorage | undefined,
  key: string,
  defaultOn: boolean,
  events?: Partial<Pick<EventTarget, "addEventListener">>,
) {
  const enabled = ref(readSwitch(storage, key, defaultOn));
  function setEnabled(value: boolean): void {
    try {
      resolveStorage(storage)?.setItem(key, value ? "on" : "off");
    } catch {
      // The choice still applies to this tab.
    }
    enabled.value = value;
  }
  events?.addEventListener?.("storage", (event) => {
    const changed = (event as StorageEvent).key;
    if (changed === null || changed === key) enabled.value = readSwitch(storage, key, defaultOn);
  });
  return { enabled: readonly(enabled), setEnabled };
}
