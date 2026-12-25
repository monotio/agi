import { test, expect } from "./test.ts";
import { cacheGame, enterCreateMode, screenText, textHook } from "./engineProbe.ts";
import { testProjectId } from "../test/identity.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildView } from "../../src/view/view.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";

test("Play keeps an open message, starts the room again for its new text, and offers Restart when the room cannot start @webkit-desktop", async ({
  page,
}) => {
  const game = createContainer();
  // A VIEW chosen by a variable can be deleted while the room still needs it.
  const room = (text: string, last = "") =>
    `if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();assignn(v90,1);load.view.v(v90);}increment(v80);print("${text}");${last}return;`;
  const logic = (source: string) => assembleLogic(source, { dictionary: new Map() }).payload;
  game.putResource("logic", 0, logic("if(equaln(v0,0)){new.room(1);}call.v(v0);return;"));
  game.putResource("logic", 1, logic(room("Original moment")));
  game.putResource(
    "view",
    1,
    buildView({ loops: [{ cels: [{ width: 1, height: 1, pixels: [1] }] }] }),
  );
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
  const change = async (key: string, content: string | null) => {
    const updated = await page.evaluate(
      async (change) => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        // As the button does: the room to start, should the change need it.
        return session.update([change], false, { room: 1 });
      },
      { key, content },
    );
    expect(updated.status, JSON.stringify(updated)).toBe("committed");
  };
  const mode = (name: string) => page.getByRole("radio", { name, exact: true });
  const [play, note, notice] = [
    mode("Play"),
    page.getByTestId("return-note"),
    page.getByTestId("return-notice"),
  ];

  await change("logic:1", room("Original moment", "assignn(v81,9);"));
  await play.click();
  await expect(play).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => screenText(page)).toContain("Original moment");
  await expect(note).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("message-kept.png") });

  await enterCreateMode(page);
  await change("logic:1", room("Changed moment"));
  await play.click();
  await expect(note).toHaveText("Room 1 started fresh with your changes.");
  await expect.poll(() => screenText(page)).toContain("Changed moment");

  await enterCreateMode(page);
  await change("view:1", null);
  await play.click();
  await expect(notice).toContainText(
    "VIEW 1 was removed. Choose Restart to play from the beginning.",
  );
  await expect(mode("Create")).toHaveAttribute("aria-checked", "true");
  expect((await textHook(page)).room).toBe(1);
  await page.screenshot({ path: test.info().outputPath("return-refused.png") });
  await change("logic:1", room("Mended moment").replace("load.view.v(v90);", ""));
  await notice.getByRole("button", { name: "Restart", exact: true }).click();
  await expect(notice).toBeHidden();
  await expect(play).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => screenText(page)).toContain("Mended moment");
});
