import { applySoundPreset } from "../../../../src/sound/presets.ts";
import { createSoundDocument } from "../../../../src/sound/document.ts";
import type { ProjectSnapshot } from "../../../../src/authoring/projectModel.ts";
import type { ProfileId } from "../../../../src/runtime/profile.ts";
import { parseWordsTok } from "../../../../src/logic/words.ts";
import { buildView } from "../../../../src/view/view.ts";
import { nextWordGroup } from "./wordGroups.ts";
import {
  freeResourceNumber,
  prepareGuidedAddRoom,
  prepareGuidedBoilerplate,
  prepareGuidedPlaceEgo,
  prepareGuidedRespondToCommand,
  prepareGuidedConnectDoor,
  prepareGuidedItem,
  prepareGuidedPlaySound,
} from "../../../../src/authoring/guidedProject.ts";
import type { BoilerplatePart } from "../../../../src/authoring/boilerplateParts.ts";

export type WorkspaceAction =
  | { kind: "add-room"; title: string }
  | { kind: "make-room"; key: string }
  | { kind: "place-ego"; room: number; x: number; y: number; view: number }
  | {
      kind: "response";
      room: number;
      command: string;
      response: string;
      alsoCommands?: readonly string[];
      teach?: { word: string; sameAs?: number };
    }
  | {
      kind: "door";
      room: number;
      destination: number;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      /** `view` dresses the hero of a room that has none yet. */
      arrival?: { x: number; y: number; view?: number };
    }
  /** Without a `view` the thing gets a blank one to draw. */
  | {
      kind: "add-item";
      room: number;
      name: string;
      view?: number;
      x: number;
      y: number;
      response: string;
    }
  | { kind: "play-sound"; room: number; sound: number; command: string; preset?: string }
  | { kind: "boilerplate"; part: BoilerplatePart };

/** A thing nobody has drawn yet: a yellow square, so that the game shows where it lies. */
export function undrawnThing(): Uint8Array {
  const cel = { width: 8, height: 8, transparentColor: 15, pixels: new Uint8Array(64).fill(14) };
  return buildView({ loops: [{ cels: [cel] }] });
}

/** One search for each state of the game: a large one takes a moment, and a form asks per letter. */
const freeNumbers = new WeakMap<
  ProjectSnapshot,
  Partial<Record<"view" | "sound", ReturnType<typeof freeResourceNumber>>>
>();

/** Guided kernels prepare detached changes; ProjectSession owns their admission and History. */
export function prepareWorkspaceAction(
  snapshot: ProjectSnapshot,
  profileId: ProfileId,
  action: WorkspaceAction,
) {
  const context = {
    documents: snapshot.documents(),
    files: Object.fromEntries(snapshot.lastAdmissibleBuild!.files()),
    built: snapshot.lastAdmissibleBuild!.documents(),
    profileId,
  };
  const freeNumber = (kind: "view" | "sound", full: string) => {
    const found = freeNumbers.get(snapshot) ?? {};
    freeNumbers.set(snapshot, found);
    const free = (found[kind] ??= freeResourceNumber(context, kind));
    return "id" in free || free.code !== "occupied" ? free : { ...free, message: full };
  };
  switch (action.kind) {
    case "add-room":
      return prepareGuidedAddRoom(context, { title: action.title });
    case "make-room":
      return prepareGuidedAddRoom(context, {
        existingPicture: Number(action.key.slice("picture:".length)),
      });
    case "place-ego":
      return prepareGuidedPlaceEgo(context, action);
    case "response": {
      const documents = { ...snapshot.documents() };
      const changes: Record<string, string | Uint8Array | null> = {};
      if (action.teach) {
        const content = documents["words"];
        const words: [string, number][] =
          typeof content === "string"
            ? JSON.parse(content)
            : content instanceof Uint8Array
              ? parseWordsTok(content).map(({ word, id }) => [word, id])
              : [];
        const { word, sameAs } = action.teach;
        if (words.some(([entry]) => entry === word))
          return {
            ok: false as const,
            message: `“${word}” already has a meaning. Try the sentence again.`,
          };
        if (
          sameAs !== undefined &&
          ([0, 1, 9999].includes(sameAs) || !words.some(([, id]) => id === sameAs))
        )
          return { ok: false as const, message: "Choose a meaning from your game's words." };
        words.push([word, sameAs ?? nextWordGroup(words)]);
        changes["words"] = JSON.stringify(words);
        documents["words"] = changes["words"];
      }
      const showCode = [];
      let prepared;
      let note: string | undefined;
      for (const command of [action.command, ...(action.alsoCommands ?? [])]) {
        context.documents = documents;
        prepared = prepareGuidedRespondToCommand(context, {
          ...action,
          command,
        });
        if (!prepared.ok) return prepared;
        for (const change of prepared.changes) {
          changes[change.key] = change.content;
          if (change.content === null) delete documents[change.key];
          else documents[change.key] = change.content;
        }
        showCode.push(...prepared.showCode);
        note ??= prepared.note;
      }
      return {
        ...prepared!,
        ...(note === undefined ? {} : { note }),
        changes: Object.entries(changes).map(([key, content]) => ({ key, content })),
        showCode,
      };
    }
    case "door":
      return prepareGuidedConnectDoor(context, {
        room: action.room,
        destination: action.destination,
        box: action,
        ...(action.arrival ? { arrival: action.arrival } : {}),
      });
    case "add-item": {
      if (action.view !== undefined)
        return prepareGuidedItem(context, { ...action, view: action.view });
      const free = freeNumber("view", "VIEWS is full. Pick a VIEW.");
      if (!("id" in free)) return free;
      const view = free.id;
      const drawing = { key: `view:${view}`, content: undrawnThing() };
      context.documents = { ...context.documents, [drawing.key]: drawing.content };
      const prepared = prepareGuidedItem(context, { ...action, view, newView: true });
      return prepared.ok ? { ...prepared, changes: [...prepared.changes, drawing] } : prepared;
    }
    case "boilerplate":
      return prepareGuidedBoilerplate(context, { part: action.part });
    case "play-sound": {
      let { sound } = action;
      let cue: { key: string; content: Uint8Array } | undefined;
      if (action.preset) {
        const free = freeNumber("sound", "SOUNDS is full. Edit an existing sound.");
        if (!("id" in free)) return free;
        sound = free.id;
        cue = {
          key: `sound:${sound}`,
          content: applySoundPreset(createSoundDocument({ profileId }), action.preset).encode(),
        };
        context.documents = { ...context.documents, [cue.key]: cue.content };
      }
      const prepared = prepareGuidedPlaySound(context, {
        room: action.room,
        sound,
        command: action.command,
      });
      return prepared.ok && cue ? { ...prepared, changes: [...prepared.changes, cue] } : prepared;
    }
  }
}
