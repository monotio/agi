/**
 * A tab left open across a release: the parts it loads on demand are gone from
 * the site. This decides what to tell the player and when Reload may leave.
 */
import { reactive } from "vue";

export interface StaleVersionDeps {
  /** The app's page as the site serves it now, or null when it cannot be reached. */
  readonly servedPage: () => Promise<string | null>;
  /** The entry script the open page loaded. */
  readonly entry: string | null;
  readonly reload: () => void;
  /** Store unsaved work; throws naming what could not be saved. */
  readonly save?: (() => Promise<void>) | undefined;
}

export interface StaleVersion {
  readonly state: {
    /** What to announce; null shows nothing. */
    kind: "new-version" | "not-loaded" | null;
    busy: boolean;
    /** Why the last Reload stayed on the page. */
    problem: string;
  };
  /**
   * A part of the app failed to load. The screen that asked for it reads `cause` next and shows it
   * in its own line, so the browser's text with the file's address gives way to a plain sentence.
   */
  partFailed(cause?: Error): Promise<void>;
  reload(): Promise<void>;
  /** Close the notice; a later failure raises it again. */
  dismiss(): void;
}

let appSave: (() => Promise<void>) | undefined;

/** The running app names how its unsaved work is stored. */
export function registerSaveBeforeReload(save: () => Promise<void>): void {
  appSave = save;
}

/** Store whatever the running app holds; a page still starting holds nothing. */
export async function saveBeforeReload(): Promise<void> {
  await appSave?.();
}

/** Each build names its entry script by its content. */
function entryScript(html: string): string | null {
  const tag = html.match(/<script\b[^>]*\btype="module"[^>]*>/)?.[0];
  return tag?.match(/\bsrc="([^"]+)"/)?.[1] ?? null;
}

export function createStaleVersion(deps: StaleVersionDeps): StaleVersion {
  const state = reactive<StaleVersion["state"]>({ kind: null, busy: false, problem: "" });
  return {
    state,
    dismiss() {
      state.kind = null;
      state.problem = "";
    },
    async partFailed(cause) {
      if (cause)
        Object.defineProperties(cause, {
          name: { value: "Error" },
          message: { value: "Part of the app did not load." },
        });
      const served = await deps.servedPage();
      const entry = served === null ? null : entryScript(served);
      if (entry !== null && entry !== deps.entry) state.kind = "new-version";
      else state.kind ??= "not-loaded";
    },
    async reload() {
      if (state.busy) return;
      state.busy = true;
      state.problem = "";
      try {
        // Leaving for a site that cannot be reached would lose the running page.
        if ((await deps.servedPage()) === null) {
          state.problem =
            "The site can't be reached. Check your connection, then try Reload again.";
          return;
        }
        await deps.save?.();
        deps.reload();
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        state.problem = `Your latest work isn't saved yet. ${reason}`;
      } finally {
        state.busy = false;
      }
    },
  };
}
