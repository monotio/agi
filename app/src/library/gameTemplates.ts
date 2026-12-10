import { parseAdventureTemplate } from "../../../src/template/template.ts";

export interface GameTemplateMetadata {
  id: string;
  title: string;
  description: string;
}

export interface GameTemplate extends GameTemplateMetadata {
  rawMarkdown: string;
}

/** Card metadata stays in the entry chunk; each full brief loads only when used. */
const BUILTIN_TEMPLATE_LOADERS: Record<string, () => Promise<{ default: string }>> = {
  "knights-trial": () => import("../../../games/knights-trial/SKILL.md?raw"),
  "badge-of-millhaven": () => import("../../../games/badge-of-millhaven/SKILL.md?raw"),
  "mop-jockey": () => import("../../../games/mop-jockey/SKILL.md?raw"),
  "polyester-nights": () => import("../../../games/polyester-nights/SKILL.md?raw"),
};

const TEMPLATE_TITLES: Record<string, string> = {
  "knights-trial": "Knight's Trial",
  "badge-of-millhaven": "Badge of Millhaven",
  "mop-jockey": "Mop Jockey",
  "polyester-nights": "Polyester Nights",
};

const TEMPLATE_DESCRIPTIONS: Record<string, string> = {
  "knights-trial":
    "A young knight-errant crosses Thornwall's moat to recover three lost relics and save the realm.",
  "badge-of-millhaven":
    "A coastal patrol officer works a midnight hit-and-run by the book, where procedure keeps the case alive.",
  "mop-jockey":
    "A napping spaceship janitor wakes to red klaxons, alien raiders, and a fifteen-minute self-destruct.",
  "polyester-nights":
    "Dale Dorsey hits Mirage City in a white leisure suit with forty dollars and blind optimism.",
};

export const BUILTIN_TEMPLATES: GameTemplateMetadata[] = Object.keys(BUILTIN_TEMPLATE_LOADERS).map(
  (id) => ({
    id,
    title: TEMPLATE_TITLES[id] ?? id,
    description: TEMPLATE_DESCRIPTIONS[id] ?? "Adventure template",
  }),
);

/** Load one built-in brief; the browser fetches only that template's markdown chunk. */
export async function loadTemplateMarkdown(id: string): Promise<string> {
  const load = BUILTIN_TEMPLATE_LOADERS[id];
  if (!load) throw new Error(`Unknown built-in adventure template: ${id}`);
  return (await load()).default;
}

export function parseCustomTemplate(rawMarkdown: string): GameTemplate {
  const parsed = parseAdventureTemplate(rawMarkdown);
  const id = parsed.id || "custom-adventure";
  return {
    id,
    title: parsed.title || "Custom Adventure",
    description: parsed.description || "A user-authored adventure template",
    rawMarkdown,
  };
}

/** Show the complete custom outline before the same markdown enters Genesis. */
export function completeAdventureOutline(source: string, title: string): string {
  try {
    parseAdventureTemplate(source);
    return source;
  } catch {
    return `---\nname: custom\n---\n# ${title}\n\n## Premise\n${source}`;
  }
}
