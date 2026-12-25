/**
 * A person at work in Create, in any order: typing, renaming, Launches, Update, Undo, an Agent
 * change, two games, two tabs, a refused write and a closed tab. Everything the person makes
 * carries a mark of its own, so what is kept and what is lost can be read back from the text.
 */
import assert from "node:assert/strict";
import type { ProjectContent } from "../../src/authoring/projectContent.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createContainer } from "../../src/container/container.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { createBrowser, type Profile, type Refusal } from "./browserPages.ts";
import { testProjectId } from "./identity.ts";
import { createWorkspacePage, type WorkspacePage } from "./workspacePages.ts";

type Place = "top" | "bottom";
type TextPart = "logic:1" | "logic:2" | "notes";
export type Step = { readonly page: 0 | 1; readonly wait: number } & (
  | { readonly do: "type"; readonly part: TextPart; readonly place: Place }
  | { readonly do: "rename"; readonly room: 1 | 2 }
  | { readonly do: "launch" }
  | { readonly do: "update"; readonly restart: boolean }
  | { readonly do: "undo" | "redo" | "discard" | "takeBack" | "rest" | "switch" }
  | { readonly do: "agent"; readonly part: TextPart; readonly place: Place }
  | { readonly do: "choose"; readonly keep: "edit" | "game" }
  | { readonly do: "refuse"; readonly kind: Refusal; readonly ms: number }
  | { readonly do: "leave"; readonly how: "close" | "crash" }
);

const MARK = /zp\d+q/g;
const marksIn = (content: unknown): string[] =>
  typeof content === "string" ? (content.match(MARK) ?? []) : [];
const marksOf = (documents: Readonly<Record<string, ProjectContent>>): Set<string> =>
  new Set(Object.values(documents).flatMap(marksIn));
const GAMES = ["garden", "library"].map(testProjectId);
const START = {
  "logic:0": "return;\n",
  "logic:1": 'print("Home");\nreturn;\n',
  "logic:2": 'print("Meadow");\nreturn;\n',
  notes: "Plan\n",
  world: JSON.stringify({
    rooms: {
      1: { title: "Home", description: "", exits: {} },
      2: { title: "Meadow", description: "", exits: {} },
    },
    facts: {},
    quests: {},
  }),
};

function withLine(part: TextPart, text: string, mark: string, place: Place): string {
  const line = part === "notes" ? `${mark}\n` : `print("${mark}");\n`;
  if (place === "top") return line + text;
  const end = part === "notes" ? text.length : text.lastIndexOf("return;");
  return text.slice(0, end) + line + text.slice(end);
}

/** What the person made and has not taken back, with how it was made. */
interface Made {
  readonly mark: string;
  readonly key: string;
  readonly by: "typing" | "world" | "agent";
}
interface Claim {
  readonly project: ProjectId;
  readonly said: string;
  readonly at: number;
  readonly shown: ReadonlySet<string>;
  readonly alone: boolean;
  /** The other page has pressed Undo, Redo or Discard, which this one may not have heard of. */
  readonly outdated: boolean;
  readonly store: Profile;
}

export async function createOrders() {
  const browser = createBrowser(1);
  let gained: { project: ProjectId; marks: Set<string> }[] = [];
  let inGame = new Map<ProjectId, Set<string>>();
  const published = (project: ProjectId, documents: Readonly<Record<string, ProjectContent>>) => {
    const next = marksOf(documents);
    const before = inGame.get(project) ?? new Set();
    const marks = new Set([...next].filter((mark) => !before.has(mark)));
    if (marks.size) gained.push({ project, marks });
    inGame.set(project, next);
  };
  const pages = [
    await createWorkspacePage(browser, 1, published),
    await createWorkspacePage(browser, 2, published),
  ] as const;
  const probe = await createWorkspacePage(browser, 3);

  /** Everything of the person's that one open page shows or offers. */
  function reach(page: WorkspacePage, project: ProjectId, store = browser.profile): Set<string> {
    const open = page.opened;
    const found = new Set(page.recoveries(project, store).flatMap(marksIn));
    if (open?.session.projectId !== project) return found;
    const drafts = open.session.drafts();
    const aside = [...drafts.waiting(), ...drafts.leftovers()];
    // A notice names these parts: the game's version is one choice away.
    for (const key of [...open.project.waitingEdits.value, ...open.project.overlappingEdits.value])
      aside.push({ key, content: open.session.model.capture().read(key)?.content ?? null });
    for (const text of [
      ...Object.values(open.project.workingDocuments.value),
      ...aside.map(({ content }) => content),
      ...(open.project.editingPaused.value
        ? Object.values(open.editor.unsavedEdits.value?.() ?? {})
        : []),
    ])
      for (const mark of marksIn(text)) found.add(mark);
    return found;
  }

  async function run(steps: readonly Step[], seed: number, trace?: (line: string) => void) {
    for (const page of [...pages, probe]) await page.stop("crash");
    await browser.reset(seed);
    inGame = new Map();
    gained = [];
    const made = new Map<ProjectId, Map<string, Made>>(GAMES.map((id) => [id, new Map()]));
    const presses = new Map<ProjectId, number>();
    /** The page that alone has opened a game and read all of it, or both. */
    const shared = new Map<ProjectId, number | "both">();
    /** What each page is on its way to open. */
    const openings = new Map<number, ProjectId>();
    const steppedBack = new Set<string>();
    /** Typing into a part that waits for a choice is refused, also while Undo runs. */
    let typingRefused = 0;
    /** Pages left after a question or a notice: what they showed and what storage held then. */
    const departures: {
      readonly project: ProjectId;
      readonly mine: ReadonlySet<string>;
      readonly refused: boolean;
      readonly store: Profile;
    }[] = [];
    /** A tab that ends within the moment a Discard takes may bring the discarded text back. */
    const discarded = new Set<string>();
    /** Names that a later name took the place of, and versions the person chose against. */
    const replaced = new Set<string>();
    const claims: Claim[] = [];
    const claimed = new Set<string>();
    const running = new Set<Promise<void>>();
    /** Pages on their way from one game to the next. */
    const leaving = new Set<number>();
    const at: [ProjectId, ProjectId] = [GAMES[0]!, GAMES[0]!];
    let count = 0;
    const say = (line: string) => trace?.(`${Math.round(browser.now)} ${line}`);
    const mark = () => `zp${++count}q`;
    const failures: string[] = [];

    /** Start an action as a click does: nothing waits for it, and what it refuses is shown. */
    function start(name: string, action: () => Promise<unknown>): void {
      const task = action().then(
        () => {},
        (cause: unknown) => say(`${name} said: ${cause instanceof Error ? cause.message : cause}`),
      );
      running.add(task);
      void task.then(() => running.delete(task));
    }
    function checkClaims(): void {
      for (const [index, page] of pages.entries()) {
        const open = page.opened;
        if (!open || !page.alive || open.project.editingPaused.value) continue;
        const said = open.editor.save.value;
        if (said !== "Saved" && said !== "Draft saved") continue;
        const shown = marksOf(open.project.workingDocuments.value);
        const project = open.session.projectId;
        const name = `${project} ${said} ${[...shown].sort().join()}`;
        if (claimed.has(name)) continue;
        claimed.add(name);
        claims.push({
          project,
          said,
          at: browser.now,
          shown,
          alone: shared.get(project) === index && open.session.drafts().isReady(),
          // A step taken back in the other tab, or by a closed tab whose save has yet to follow.
          outdated:
            steppedBack.has(`${1 - index} ${project}`) ||
            (shared.get(project) === "both" && steppedBack.has(`${index} ${project}`)),
          store: browser.snapshot(),
        });
      }
    }
    const pass = (ms: number) => browser.advance(ms, checkClaims);

    async function visit(index: 0 | 1, project: ProjectId, action: () => Promise<unknown>) {
      at[index] = project;
      const other = pages[1 - index]!;
      // Opened while the database refuses writes, a game shows what is stored. A save that a
      // closed tab left behind stays in the journal and follows at the next opening.
      if ((shared.get(project) ?? index) !== index || refusing()) shared.set(project, "both");
      else shared.set(project, index);
      openings.set(index, project);
      const opened = action().finally(() => openings.delete(index));
      await opened.catch((cause: unknown) => {
        if (pages[index].alive && !refusing() && !/page is closed/.test(String(cause)))
          failures.push(`A game did not open: ${String(cause)}`);
        throw cause;
      });
      // The game belongs to the page that opened it last; the other one hears of it. Only this
      // place knows how two pages settle that. Every rule asks what the person sees.
      browser.after(5 + browser.random() * 25, () => {
        if (other.opened?.session.projectId === project && pages[index].opened)
          other.opened.state.otherTab = true;
      });
    }
    const release = (project: ProjectId, gone: Iterable<string>) => {
      for (const entry of gone) made.get(project)!.delete(entry);
    };

    async function act(step: Step): Promise<void> {
      const page = pages[step.page];
      const project = page.opened?.session.projectId ?? at[step.page];
      if (step.do === "refuse") {
        for (const opening of openings.values()) shared.set(opening, "both");
        return browser.refuseWrites(step.kind, step.ms);
      }
      if (!page.alive || (!page.opened && !openings.has(step.page))) {
        // The person opens the game again, in the same tab or another.
        const next = step.do === "switch" ? GAMES.find((id) => id !== project)! : project;
        start("open", () =>
          visit(step.page, next, () => (page.alive ? page.open(next) : page.start(next))),
        );
        return;
      }
      const open = page.opened;
      if (!open) return;
      const { editor, session, project: workspace, state } = open;
      const paused = workspace.editingPaused.value;
      const busy = editor.busy.value;
      // What the person makes as a game closes lives on in browser storage, which must accept it.
      if (leaving.has(step.page) && refusing() && step.do !== "leave" && step.do !== "agent")
        return;
      /** The person goes on although the notice asks for a download first. */
      const goOnPastNotice = () => {
        if (/Download your unsaved edits/.test(editor.save.value))
          departures.push({
            project,
            mine: reach(page, project),
            refused: true,
            store: browser.snapshot(),
          });
      };
      switch (step.do) {
        case "type": {
          // The editors open for typing once the unsaved edits have loaded.
          if (paused || !workspace.sessionOpen.value) return;
          const typed = mark();
          const before = workspace.text(step.part);
          if (before === undefined) return;
          const next = withLine(step.part, before, typed, step.place);
          workspace.edit(step.part, next);
          if (workspace.text(step.part) === next)
            made.get(project)!.set(typed, { mark: typed, key: step.part, by: "typing" });
          else if (!editor.error.value)
            failures.push(`Typing ${typed} into ${step.part} vanished without a word.`);
          else {
            typingRefused++;
            say(`typing refused: ${editor.error.value}`);
          }
          return;
        }
        case "rename":
        case "launch": {
          // Launches are read-only while an action runs. An open name field still takes Enter.
          if (paused || (step.do === "launch" && workspace.actionBusy.value)) return;
          const named = mark();
          const pending = workspace.getConnection()!.pendingWorldEdits;
          const earlier = pending.size;
          if (step.do === "rename") workspace.renameRoom(step.room, `Room ${named}`);
          else {
            const world = JSON.parse(String(workspace.workingDocuments.value["world"] ?? "{}")) as {
              launches?: Parameters<typeof workspace.editLaunches>[0];
            };
            const current = workspace.pendingLaunches.value ?? world.launches ?? {};
            workspace.editLaunches({
              ...current,
              1: { entries: [...(current[1]?.entries ?? []), { id: named, name: named }] },
            });
          }
          const edit = [...pending].at(-1);
          if (!edit || pending.size === earlier) {
            failures.push(`The new name ${named} vanished without a word.`);
            return;
          }
          start(step.do, () =>
            edit.done.then(() => {
              // A later name of the same room replaces the earlier one.
              if (step.do === "rename")
                for (const [old, { key }] of made.get(project)!)
                  if (key === `room:${step.room}`) {
                    made.get(project)!.delete(old);
                    replaced.add(old);
                  }
              made.get(project)!.set(named, {
                mark: named,
                key: step.do === "rename" ? `room:${step.room}` : "launches",
                by: "world",
              });
            }),
          );
          return;
        }
        case "update":
          if (!paused && !busy) start("Update", () => editor.update.value!(step.restart));
          return;
        case "undo":
        case "redo": {
          const can = step.do === "undo" ? editor.canUndo.value : editor.canRedo.value;
          if (paused || !can || (busy && !editor.stepsWait.value)) return;
          presses.set(project, (presses.get(project) ?? 0) + 1);
          steppedBack.add(`${step.page} ${project}`);
          start(step.do, async () => {
            const refused = typingRefused;
            await editor.historyStep.value!(step.do as "undo" | "redo");
            if (/Choose which/.test(editor.error.value) && typingRefused === refused)
              failures.push(
                `A question about another edit locks ${step.do}: ${editor.error.value}`,
              );
          });
          return;
        }
        case "discard": {
          if (busy || (!editor.changeCount.value && !workspace.closedTabEdits.value.length)) return;
          const mine = reach(page, project);
          const kept = marksOf(session.model.capture().documents());
          steppedBack.add(`${step.page} ${project}`);
          const dropped = [...mine].filter((entry) => !kept.has(entry));
          for (const entry of dropped) discarded.add(entry);
          start("Discard", () =>
            editor.discardDrafts.value!()
              // Without a way back the creator is asked, and says yes.
              .then(() => {
                if (!editor.discardAsked.value) return undefined;
                editor.discardAsked.value = false;
                return editor.discardDrafts.value!(true);
              })
              .then(() => release(project, dropped)),
          );
          return;
        }
        case "agent": {
          // The Agent applies its change when it is done, also while an Update runs.
          if (paused) return;
          const answer = mark();
          start("Agent", async () => {
            const base = session.model.capture();
            const before = base.read(step.part)?.content;
            if (typeof before !== "string") return;
            const content = withLine(step.part, before, answer, step.place);
            const result = await session.submit({
              proposal: session.model.propose(base, "Agent", [{ key: step.part, content }]),
              label: "AI: change",
              origin: "agent",
              author: "agent",
            });
            if (result.status !== "committed") return;
            made.get(project)!.set(answer, { mark: answer, key: step.part, by: "agent" });
            if (session.drafts().status().canRedo)
              failures.push("Redo goes on after a new change.");
          });
          return;
        }
        case "choose": {
          const key = workspace.waitingEdits.value[0];
          if (!key || paused || busy) return;
          const edit = marksIn(
            session
              .drafts()
              .waiting()
              .find((entry) => entry.key === key)?.content,
          );
          const game = marksIn(session.model.capture().read(key)?.content);
          workspace.chooseWaitingEdit(key, step.keep);
          // A choice holds even when browser storage refuses the copy of it, which is said.
          if (
            session
              .drafts()
              .waiting()
              .some((entry) => entry.key === key)
          )
            return;
          const [kept, left] = step.keep === "edit" ? [edit, game] : [game, edit];
          const dropped = left.filter((entry) => !kept.includes(entry));
          for (const entry of dropped) replaced.add(entry);
          release(project, dropped);
          return;
        }
        case "switch": {
          const next = GAMES.find((id) => id !== project)!;
          goOnPastNotice();
          leaving.add(step.page);
          start("switch", async () => {
            try {
              if (!state.staleTab) await editor.flush.value?.();
              await visit(step.page, next, () => page.open(next));
            } finally {
              leaving.delete(step.page);
            }
          });
          return;
        }
        case "takeBack":
          if (!paused) return;
          goOnPastNotice();
          start("Take back", async () => {
            if (!state.staleTab) await editor.flush.value?.();
            if (!(await session.storeDrafts()) && !state.staleTab)
              throw new Error("This tab's edits are not stored.");
            await visit(step.page, project, () => page.open(project));
          });
          return;
        case "leave": {
          const asked = page.asksBeforeLeaving();
          // Work that a notice calls unsaved is not promised to survive the tab.
          const refused =
            refusing() ||
            /Could not save|Download your unsaved edits/.test(editor.save.value) ||
            /Retry saving before closing|Then press Retry here/.test(editor.error.value);
          const mine = reach(page, project);
          running.clear();
          leaving.delete(step.page);
          await page.stop(step.how);
          if (asked) departures.push({ project, mine, refused, store: browser.snapshot() });
          return;
        }
        case "rest":
          return;
      }
    }
    let refusedUntil = 0;
    const refusing = () => browser.now < refusedUntil;

    /** Open the game from `store` as a new page would, once every other page is gone. */
    async function read(project: ProjectId, store: Profile): Promise<WorkspacePage> {
      let failure: unknown;
      let ready = false;
      void probe.start(project, store).then(
        () => (ready = true),
        (cause: unknown) => {
          failure = cause;
          ready = true;
        },
      );
      for (let turn = 0; turn < 200 && !ready; turn++) await browser.advance(50);
      if (failure) throw failure;
      assert.ok(ready, `${project} never opened again`);
      return probe;
    }

    /** With storage working again, wait for everything to end and read what is left. */
    async function rest(): Promise<void> {
      browser.acceptWrites();
      refusedUntil = 0;
      await pass(4000);
      for (const page of pages)
        if (page.opened?.editor.save.value === "Could not save. Retry")
          start("Retry", () => page.opened!.project.retrySave());
      for (let turn = 0; turn < 40 && running.size; turn++) await pass(500);
      await pass(1000);
      if (running.size) failures.push(`${running.size} actions never ended.`);
      for (const [index, page] of pages.entries()) {
        const open = page.opened;
        if (!open || open.project.editingPaused.value) continue;
        if (open.editor.busy.value) failures.push(`Page ${index} stays busy.`);
        if (!["Saved", "Draft saved"].includes(open.editor.save.value))
          failures.push(
            `Page ${index} never says Saved again: ${open.editor.save.value} (${open.editor.error.value})`,
          );
        const waiting = open.session
          .drafts()
          .waiting()
          .map(({ key }) => key);
        for (const key of waiting)
          if (!open.project.waitingEdits.value.includes(key))
            failures.push(`The edit of ${key} waits and no notice names it.`);
      }
      // The browser asked first. Text is journaled as it is typed and must survive even so.
      for (const { project, mine, refused, store } of departures.splice(0)) {
        const left = reach(await read(project, store), project, store);
        await probe.stop("crash");
        release(
          project,
          [...mine].filter(
            (entry) =>
              !left.has(entry) && (refused || made.get(project)!.get(entry)?.by !== "typing"),
          ),
        );
      }
      for (const project of GAMES) {
        const mine = made.get(project)!;
        const found = new Set(
          pages.flatMap((page) => (page.opened ? [...reach(page, project)] : [])),
        );
        // What no open page shows may still be stored, and the next page to open shows it.
        if ([...mine.keys()].some((entry) => !found.has(entry))) {
          for (const entry of reach(await read(project, browser.snapshot()), project))
            found.add(entry);
          await probe.stop("crash");
        }
        const gone = [...mine.keys()].filter((entry) => !found.has(entry));
        const allowed = presses.get(project) ?? 0;
        let used = 0;
        while (used <= allowed && !undoneBy(gone, mine, used, project)) used++;
        if (used > allowed)
          failures.push(
            `${project} lost ${gone.map((entry) => `${entry} (${mine.get(entry)!.by} in ${mine.get(entry)!.key})`).join(", ")} after ${allowed} presses of Undo or Redo.`,
          );
        release(project, gone);
        // A second page may still show what the first took back, and lose it later.
        presses.set(project, shared.get(project) === "both" ? Math.max(0, allowed - used) : 0);
      }
    }
    /** Whether `allowed` presses can have taken back exactly these: one step or change each. */
    function undoneBy(
      gone: readonly string[],
      mine: ReadonlyMap<string, Made>,
      allowed: number,
      project: ProjectId,
    ): boolean {
      if (!gone.length) return true;
      if (!allowed) return false;
      const first = gone[0]!;
      const { key, by } = mine.get(first)!;
      const groups = [
        ...gained.filter((entry) => entry.project === project).map(({ marks }) => marks),
        ...(by === "agent"
          ? []
          : [
              new Set(
                gone.filter((entry) => {
                  const other = mine.get(entry)!;
                  return other.by === by && (by === "world" || other.key === key);
                }),
              ),
            ]),
      ].filter((group) => group.has(first));
      return groups.some((group) =>
        undoneBy(
          gone.filter((entry) => !group.has(entry)),
          mine,
          allowed - 1,
          project,
        ),
      );
    }

    // Two stored games, and the first one open in the first page.
    for (const [index, id] of GAMES.entries()) {
      const compiled = compileProjectDocuments({
        files: Object.fromEntries(createContainer().files),
        documents: START,
        profileId: "2.936",
      });
      start("store", async () => {
        if (index === 0) await pages[0].start(id).catch(() => {});
        await pages[0].storage.commitProject({
          projectId: id,
          workspaceId: "initial",
          commitId: "initial",
          expected: null,
          buildId: compiled.build.identity.buildId,
          documents: [],
          data: {
            title: id,
            files: Object.fromEntries(compiled.files()),
            words: [],
            workspace: writeProjectWorkspace(START),
            authoringConventions: { version: 1 },
          },
        });
      });
      await pass(1000);
    }
    start("open", () => visit(0, GAMES[0]!, () => pages[0].open(GAMES[0]!)));
    await pass(1000);

    for (const step of steps) {
      say(`page ${step.page} ${JSON.stringify(step)}`);
      if (step.do === "refuse") refusedUntil = browser.now + step.ms;
      await act(step);
      checkClaims();
      if (step.do === "rest") await rest();
      else await pass(step.wait);
      for (const page of pages)
        if (page.opened)
          say(
            `   ${pages.indexOf(page)}: ${page.opened.session.projectId} "${page.opened.editor.save.value}" ${page.opened.editor.error.value} | ${[...marksOf(page.opened.project.workingDocuments.value)].join()}`,
          );
    }
    await rest();
    for (const page of pages) if (page.alive) await page.stop("close");
    // A page that said Saved had said it truly: opened again from that moment, all of it is there.
    for (const claim of claims) {
      const found = await read(claim.project, claim.store);
      const all = reach(found, claim.project, claim.store);
      const missing = [...claim.shown].filter(
        (entry) =>
          !all.has(entry) && !replaced.has(entry) && !discarded.has(entry) && !claim.outdated,
      );
      const shown = marksOf(found.opened!.project.workingDocuments.value);
      const extra = claim.alone
        ? [...shown].filter((entry) => !claim.shown.has(entry) && !discarded.has(entry))
        : [];
      if (missing.length || extra.length)
        failures.push(
          `At ${Math.round(claim.at)} ${claim.project} said "${claim.said}" and storage ${missing.length ? `lacked ${missing.join()}` : `brought back ${extra.join()}`}.`,
        );
      await probe.stop("crash");
    }
    return { failures, claims: claims.length, made: count };
  }
  return { run };
}
