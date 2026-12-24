/**
 * The pictures a room draws, for its name and its previews. Tolerant readers:
 * they describe, and the backend's prepare outcome decides what is safe to write.
 */
import type { StaticRoomScan } from "../../../src/agent/roomGraph.ts";
import type { ProjectContent } from "../../../src/authoring/projectContent.ts";

/** A binding table mid-edit: values are unknown until each entry is checked. */
type BindingTable = Readonly<Record<string, unknown>>;

/** True for a plain object (JSON object), false for null and arrays. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The binding table in a document's text; `{}` on garbage. */
export function readBindings(text: string | undefined): BindingTable {
  if (text === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The numeric target of one binding entry of `kind`; null for any other shape. */
function bindingNumber(binding: unknown, kind: string): number | null {
  if (!isRecord(binding)) return null;
  return binding["kind"] === kind && Number.isInteger(binding["num"])
    ? (binding["num"] as number)
    : null;
}

/**
 * The picture a recognized room entry draws: the `assignn(v…)`/`draw.pic(…)` pattern read as
 * text. Not a parser — a wrong guess costs a name or a preview while the backend stays
 * authoritative.
 */
export function roomPictureNumber(source: string, bindingsText: string | undefined): number | null {
  const bindings = readBindings(bindingsText);
  const locals = new Map<number, number>();
  let picture: number | null = null;
  for (const line of source.split("\n")) {
    const assign = /\bassignn\(\s*([a-zA-Z0-9_]+)\s*,\s*([a-zA-Z0-9_]+)\s*\)/.exec(line);
    if (assign) {
      const targetName = assign[1]!;
      const target = /^v\d+$/.test(targetName)
        ? Number(targetName.slice(1))
        : bindingNumber(bindings[targetName], "variable");
      const operand = assign[2]!;
      const value = /^\d+$/.test(operand)
        ? Number(operand)
        : bindingNumber(bindings[operand], "picture");
      if (target !== null && value !== null) locals.set(target, value);
      continue;
    }
    const draw = /\b(?:draw|load)\.pic\(\s*([a-zA-Z0-9_]+)\s*\)/.exec(line);
    if (draw) {
      const arg = draw[1]!;
      let value: number | null | undefined;
      if (/^\d+$/.test(arg)) {
        value = Number(arg);
      } else if (/^v\d+$/.test(arg)) {
        value = locals.get(Number(arg.slice(1)));
      } else {
        const varNum = bindingNumber(bindings[arg], "variable");
        if (varNum !== null) value = locals.get(varNum);
        else value = bindingNumber(bindings[arg], "picture");
      }
      if (value !== undefined && value !== null) {
        picture = value;
        break;
      }
    }
  }
  return picture;
}

/**
 * A room's pictures from the room analysis or, until it finds one, from the room's own LOGIC
 * text. The analysis starts again after each change and answers a moment later.
 */
export function roomPictures(
  room: number,
  scans: ReadonlyMap<number, StaticRoomScan>,
  documents: Readonly<Record<string, ProjectContent>>,
): readonly number[] {
  const found = scans.get(room)?.pictures ?? [];
  const source = documents[`logic:${room}`];
  if (found.length || typeof source !== "string") return found;
  const bindings = documents["bindings"];
  const picture = roomPictureNumber(source, typeof bindings === "string" ? bindings : undefined);
  return picture === null ? [] : [picture];
}
