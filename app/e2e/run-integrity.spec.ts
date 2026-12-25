import { test, expect } from "./test.ts";
import { cacheGame, enterCreateMode, screenText } from "./engineProbe.ts";
import { testProjectId } from "../test/identity.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";

test("Play keeps an open message, and starts the room again for its new text @webkit-desktop", async ({
  page,
}) => {
  const game = createContainer();
  const room = (text: string, last = "") =>
    `if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();}increment(v80);print("${text}");${last}return;`;
  const logic = (source: string) => assembleLogic(source, { dictionary: new Map() }).payload;
  game.putResource("logic", 0, logic("if(equaln(v0,0)){new.room(1);}call.v(v0);return;"));
  game.putResource("logic", 1, logic(room("Original moment")));
  game.putResource("picture", 1, Uint8Array.of(0xf0, 1, 0xf8, 0, 0, 0xff));
  await page.goto("/");
  await cacheGame(page, {
    projectId: testProjectId("run-integrity"),
    title: "Run integrity",
    provider: "stub",
    model: "offline-stub",
    files: Object.fromEntries(game.files),
    words: [],
    roomGeneration: false,
  });
  await page.reload();
  await page.getByTestId("btn-resume-cached").click();
  await expect.poll(() => screenText(page)).toContain("Original moment");
  await enterCreateMode(page);
  await expect(page.getByTestId("part-room:1:logic")).toBeVisible();
  const change = async (content: string) => {
    const updated = await page.evaluate(async (content) => {
      const session = (
        window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
      ).__AGI_PROJECT__.getSession();
      return session.update([{ key: "logic:1", content }]);
    }, content);
    expect(updated.status, JSON.stringify(updated)).toBe("committed");
  };
  const play = page.getByRole("radio", { name: "Play", exact: true });
  const note = page.getByTestId("return-note");

  await change(room("Original moment", "assignn(v81,9);"));
  await play.click();
  await expect(play).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => screenText(page)).toContain("Original moment");
  await expect(note).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("message-kept.png") });

  await enterCreateMode(page);
  await change(room("Changed moment"));
  await play.click();
  await expect(note).toHaveText("Room 1 started fresh with your changes.");
  await expect.poll(() => screenText(page)).toContain("Changed moment");
});
