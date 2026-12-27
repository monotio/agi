import { expect } from "./test.ts";
import type { Page } from "@playwright/test";
import { AgentSession } from "../src/agent/agentSession.ts";
import { buildProjectZip } from "../src/archive/projectArchive.ts";
import { testProjectId } from "../test/identity.ts";
import { providerReply } from "../../test/provider-stream.ts";
import { configureAi, enterCreateMode, isolateStorage, textHook } from "./engineProbe.ts";

/**
 * Open a game with one room, whose exit east leads to a room that AI makes. With `otherTools` its
 * words and items were written by other tools than ours, as in an original game.
 */
export async function openGame(page: Page, mode: "Play" | "Create", otherTools = false) {
  const session = new AgentSession({ provider: "stub", apiKey: "", model: "stub" }, () => {});
  const resources = await session.startGenesis("A clearing and a hall.");
  if (otherTools)
    for (const name of ["WORDS.TOK", "OBJECT"])
      resources.files[name] = Uint8Array.from([...resources.files[name]!, 0]);
  const zip = await buildProjectZip({
    projectId: testProjectId("room-overlay"),
    title: "Room overlay",
    authoredAt: "",
    provider: "openai",
    model: "gpt-6-sol",
    ...resources,
    roomGeneration: true,
    authoringState: session.getAuthoringState(),
  });
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, {
    provider: "openai",
    model: "gpt-6.2-sol",
    key: "test-placeholder",
    budget: 5,
  });
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "room-overlay.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(zip),
  });
  // An import arrives with AI rooms off; the notice's switch turns them on.
  const rooms = page.getByRole("switch", {
    name: "AI makes new rooms when the hero walks into one",
    exact: true,
  });
  await rooms.click();
  await expect(rooms).toHaveAttribute("aria-checked", "true");
  await expect(rooms).toBeEnabled();
  await page.getByTestId("btn-resume-cached").click();
  await expect(page.locator(".game-surface:visible")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  const input = page.getByTestId("input-line");
  await input.focus();
  await input.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
  if (mode === "Create") {
    await enterCreateMode(page);
    if ((page.viewportSize()?.width ?? 0) > 900) {
      await page.getByTestId("part-room:1:picture:1").click();
      await expect(page.getByTestId("picture-studio")).toBeVisible();
    }
  }
  await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();
  await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();
}

const room = `if (isset(f5)) {
  load.pic(v0); draw.pic(v0); show.pic(); set.horizon(40);
  animate.obj(o0); set.view(o0,0); position(o0,20,120); draw(o0); accept.input();
  print("The hall is ready.");
}
if (said("west")) { new.room(1); }
if (said("north")) { new.room(3); }
return;`;

/** A reply that makes room 2, or 3 north of it, does what `also` names, and finishes. */
export function roomReply(
  id: string,
  also: { name: string; arguments: string }[] = [],
  number: 2 | 3 = 2,
) {
  const back = room.replace('"north")) { new.room(3)', '"south")) { new.room(2)');
  return providerReply("openai", {
    id,
    usage: { input_tokens: 0, output_tokens: 0 },
    output: [
      {
        type: "function_call",
        call_id: `${id}-pic`,
        name: "write_picture",
        arguments: JSON.stringify({ room: number, source: "vis 3\nfill 0,0\nend\n" }),
      },
      {
        type: "function_call",
        call_id: `${id}-logic`,
        name: "write_logic",
        arguments: JSON.stringify({ room: number, source: number === 2 ? room : back }),
      },
      ...also.map((call, index) => ({
        type: "function_call" as const,
        call_id: `${id}-also-${index}`,
        ...call,
      })),
      {
        type: "function_call",
        call_id: `${id}-finish`,
        name: "finish",
        arguments: '{"testReasons":null}',
      },
    ],
  });
}

export async function walkEast(page: Page) {
  const input = page.getByTestId("input-line");
  await input.focus();
  await input.fill("east");
  await input.press("Enter");
}

/** From now on the running game leaves this page's questions about its files open, until `answer`. */
export async function loseFileReads(page: Page) {
  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    const silent = window as unknown as { answersReads?: boolean };
    Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]) {
      const message = args[0] as { type?: string } | undefined;
      if (
        silent.answersReads ||
        !["exportFiles", "previewUpdateStatus"].includes(message?.type ?? "")
      )
        Reflect.apply(post, this, args);
    };
  });
  return {
    answer: () =>
      page.evaluate(() => {
        (window as unknown as { answersReads?: boolean }).answersReads = true;
      }),
  };
}

type FullStorage = { refusedSaves?: number; hasSpace?: boolean };

/** From now on the browser has no space left for this page's games, until `makeSpace`. */
export async function refuseSaves(page: Page) {
  await page.evaluate(() => {
    const storage = window as unknown as FullStorage;
    storage.refusedSaves = 0;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (storage.hasSpace || this.name !== "projects") return put.apply(this, args);
      storage.refusedSaves!++;
      throw new DOMException("Full storage", "QuotaExceededError");
    };
  });
  return {
    refused: () => page.evaluate(() => (window as unknown as FullStorage).refusedSaves!),
    makeSpace: () =>
      page.evaluate(() => {
        (window as unknown as FullStorage).hasSpace = true;
      }),
  };
}
