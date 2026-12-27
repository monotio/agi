import { numberedLabel, documentLabel } from "../../../../src/logic/numberedLabels.ts";
import { VOCABULARY } from "../../../../src/vocabulary.ts";
/** Resource rows shared by the parts list and Quick open. */
interface WorkspacePart {
  readonly id: string;
  readonly key: string;
  readonly label: string;
  readonly child: boolean;
  readonly live: boolean;
  readonly room?: number;
  readonly title?: string;
  /** In the plan, not in the game: its row opens the map. */
  readonly planned?: boolean;
  readonly secondary?: string;
  readonly secondaryTitle?: string;
  /** The rooms that use this resource, pending edits included. */
  readonly usedIn?: readonly number[];
}
export interface WorkspacePartGroup {
  readonly label: string;
  readonly help: string;
  readonly entries: readonly WorkspacePart[];
}
const HELP: Record<string, string> = {
  TOOLS: "Problems, messages and notes about your game.",
  "GAME STATE": "Flags and variables hold what your game remembers.",
  ROOMS: VOCABULARY.room.help,
  "SHARED LOGIC": VOCABULARY.sharedLogic.help,
  PICTURES: VOCABULARY.picture.help,
  VIEWS: VOCABULARY.view.help,
  SOUNDS: VOCABULARY.sound.help,
  OBJECTS: VOCABULARY.objects.help,
  WORDS: VOCABULARY.words.help,
};
export function workspaceParts(input: {
  readonly keys: readonly string[];
  readonly rooms: readonly {
    readonly room: number;
    readonly title?: string;
    readonly pictures: readonly number[];
    readonly resources?: readonly string[];
  }[];
  readonly names?: Readonly<Record<string, string>>;
  readonly currentRoom: number | null;
  /** The rooms of the plan. One that the game does not have yet stands among the others. */
  readonly planned?: readonly number[];
  /** While a debug session runs, its views join the data rows. */
  readonly debugging?: boolean;
}): readonly WorkspacePartGroup[] {
  const keys = new Set(input.keys);
  const rooms = new Set<number>();
  const group = (label: string, entries: WorkspacePart[]): WorkspacePartGroup => ({
    label,
    help: HELP[label]!,
    entries,
  });
  const row = (key: string, label: string, extra: Partial<WorkspacePart> = {}): WorkspacePart => ({
    key,
    id: key,
    label,
    child: false,
    live: false,
    ...extra,
  });
  const roomRows: WorkspacePart[] = [];
  for (const room of [...input.rooms].sort((a, b) => a.room - b.room)) {
    if (!keys.has(`logic:${room.room}`)) {
      if (input.planned?.includes(room.room))
        roomRows.push(
          row("map", numberedLabel("room", room.room, { rooms: input.rooms }, "row"), {
            id: `room:${room.room}`,
            room: room.room,
            planned: true,
            ...(room.title ? { title: room.title } : {}),
          }),
        );
      continue;
    }
    rooms.add(room.room);
    roomRows.push(
      row(`logic:${room.room}`, numberedLabel("room", room.room, { rooms: input.rooms }, "row"), {
        id: `room:${room.room}`,
        room: room.room,
        ...(room.title ? { title: room.title } : {}),
        live: room.room === input.currentRoom,
      }),
    );
    for (const pic of [...room.pictures].sort((a, b) => a - b)) {
      if (!keys.has(`picture:${pic}`)) continue;
      roomRows.push(
        row(`picture:${pic}`, numberedLabel("picture", pic, { names: input.names ?? {} }, "row"), {
          id: `room:${room.room}:picture:${pic}`,
          room: room.room,
          child: true,
        }),
      );
    }
    roomRows.push(
      row(
        `logic:${room.room}`,
        numberedLabel("logic", room.room, { names: input.names ?? {} }, "row"),
        {
          id: `room:${room.room}:logic`,
          child: true,
        },
      ),
    );
  }
  const resources = (kind: string, accept: (num: number) => boolean = () => true) =>
    input.keys
      .filter((key) => key.startsWith(`${kind}:`) && accept(Number(key.split(":")[1])))
      .sort((a, b) => Number(a.split(":")[1]) - Number(b.split(":")[1]))
      .map((key) => {
        const num = Number(key.split(":")[1]);
        const name = input.names?.[key];
        const users = [...input.rooms]
          .sort((a, b) => a.room - b.room)
          .filter(
            (room) =>
              rooms.has(room.room) &&
              (kind === "picture" ? room.pictures.includes(num) : room.resources?.includes(key)),
          )
          .map(({ room }) => room);
        const usedBy = users.map((room) =>
          numberedLabel("room", room, { rooms: input.rooms }, "row"),
        );
        return row(key, numberedLabel(kind, num, { name: name ?? "" }, "row"), {
          usedIn: users,
          ...(usedBy.length > 1
            ? { secondary: `${usedBy.length} rooms`, secondaryTitle: usedBy.join(", ") }
            : usedBy.length === 1
              ? { secondary: usedBy[0]! }
              : {}),
        });
      });
  return [
    group("ROOMS", roomRows),
    group(
      "SHARED LOGIC",
      resources("logic", (n) => !rooms.has(n)),
    ),
    group("PICTURES", resources("picture")),
    group("VIEWS", resources("view")),
    group("SOUNDS", resources("sound")),
    group("OBJECTS", [row("inventory", "Objects")]),
    group("WORDS", [row("words", "Words")]),
    group("GAME STATE", [row("state", "Game state")]),
    group("TOOLS", [
      row("problems", "Problems"),
      row("messages", "Messages"),
      row("notes", "Notes"),
      ...(input.debugging
        ? [
            row("debug:variables", "Variables"),
            row("debug:watch", "Watch"),
            row("debug:stack", "Call stack"),
            row("debug:breakpoints", "Breakpoints"),
          ]
        : []),
    ]),
  ];
}

/**
 * A resource has one Quick open result; room results retain both searchable IDs. A planned room has
 * no resource yet, so its own id tells it from the others on the map.
 */
export function workspaceOpenParts(
  groups: readonly WorkspacePartGroup[],
): readonly { id: string; key: string; label: string; room?: number }[] {
  const results = new Map<string, { id: string; key: string; label: string; room?: number }>();
  for (const { id, key, label, room, child, planned } of groups.flatMap((group) => group.entries)) {
    if (planned) results.set(id, { id, key, label: `${label} · Planned`, room: room! });
    else if (!results.has(key))
      results.set(key, {
        id: key,
        key,
        label: room !== undefined && !child ? `${label} · ${documentLabel(key)}` : label,
      });
  }
  return [...results.values()];
}
