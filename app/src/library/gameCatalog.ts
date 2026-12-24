import type { OpenedGame } from "../archive/gameZip.ts";

export interface GameCatalogEntry {
  id: string;
  version: string;
  title: string;
  description: string;
  author: string;
  license: string;
  preview?: string;
  load: () => Promise<OpenedGame>;
}

export const GAME_CATALOG: readonly GameCatalogEntry[] = [
  {
    id: "adventure-department",
    version: "1.2.0",
    title: "Adventure Department",
    description: "Learn pictures, views and priority in a three-room museum.",
    author: "AGI IS HERE",
    license: "MIT",
    preview: "catalog/adventure-department.png",
    load: async () => (await import("../../../games/adventure-department/game.ts")).buildTutorial(),
  },
  // The synthetic verification fixture is deliberately not a catalog entry: it
  // reaches dev and test through the fixture server (vite.config.ts), never the
  // public gallery.
];
