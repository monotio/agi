import assert from "node:assert/strict";
import { test } from "node:test";
import { captureDropHandles } from "../src/library/gameDropCapture.ts";
import { resolveGameDrop } from "../src/library/gameDrop.ts";

/** The handles are read while the drop event is live, as the library does. */
const dropGame = (data: DataTransfer) => resolveGameDrop(captureDropHandles(data));

interface EntryLike {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
  file?(success: (file: File) => void, failure?: (error: DOMException) => void): void;
  createReader?(): {
    readEntries(
      success: (entries: EntryLike[]) => void,
      failure?: (error: DOMException) => void,
    ): void;
  };
}

function fileEntry(name: string, contents: string): EntryLike {
  const file = new File([contents], name);
  return {
    isFile: true,
    isDirectory: false,
    name,
    file(success): void {
      queueMicrotask(() => success(file));
    },
  };
}

function directoryEntry(name: string, batches: EntryLike[][]): EntryLike {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader() {
      let index = 0;
      return {
        readEntries(success): void {
          const batch = batches[index++] ?? [];
          queueMicrotask(() => success(batch));
        },
      };
    },
  };
}

function transfer(
  entries: (EntryLike | null)[],
  options: { fallbackItems?: File[]; files?: File[] } = {},
): DataTransfer {
  const items = entries.map((entry, index) => ({
    kind: "file",
    type: options.fallbackItems?.[index]?.type ?? "",
    webkitGetAsEntry: entry === null ? undefined : () => entry,
    getAsFile: () => options.fallbackItems?.[index] ?? null,
  }));
  return {
    items: Object.assign(items, { item: (index: number) => items[index] ?? null }),
    files: Object.assign(options.files ?? [], {
      item: (index: number) => options.files?.[index] ?? null,
    }),
  } as unknown as DataTransfer;
}

test("folder drops preserve nested paths and consume every directory-reader batch", async () => {
  const root = directoryEntry("Space Quest", [
    [
      fileEntry("LOGDIR", "logic"),
      directoryEntry("extras", [[fileEntry("NOTES.TXT", "notes")], []]),
    ],
    [fileEntry("WORDS.TOK", "words")],
    [],
  ]);

  const dropped = await dropGame(transfer([root]));

  assert.equal(dropped.kind, "folder");
  if (dropped.kind !== "folder") return;
  assert.deepEqual(
    [...dropped.files.keys()],
    ["Space Quest/LOGDIR", "Space Quest/extras/NOTES.TXT", "Space Quest/WORDS.TOK"],
  );
  assert.equal(await dropped.files.get("Space Quest/extras/NOTES.TXT")?.text(), "notes");
});

test("drop entries are captured while the browser event is still alive", async () => {
  const root = directoryEntry("Game", [[fileEntry("LOGDIR", "logic")], []]);
  let eventAlive = true;
  const item = {
    kind: "file",
    type: "",
    webkitGetAsEntry(): EntryLike | null {
      return eventAlive ? root : null;
    },
    getAsFile(): File | null {
      return null;
    },
  };
  const items = Object.assign([item], { item: (index: number) => (index === 0 ? item : null) });
  const dataTransfer = {
    items,
    files: Object.assign([], { item: () => null }),
  } as unknown as DataTransfer;

  const pending = dropGame(dataTransfer);
  eventAlive = false;

  const dropped = await pending;
  assert.equal(dropped.kind, "folder");
});

test("a single ZIP falls back through getAsFile and DataTransfer.files", async () => {
  const zip = new File(["zip"], "game.ZIP", { type: "application/zip" });
  assert.deepEqual(await dropGame(transfer([null], { fallbackItems: [zip] })), {
    kind: "zip",
    file: zip,
  });
  assert.deepEqual(await dropGame(transfer([], { files: [zip] })), {
    kind: "zip",
    file: zip,
  });
});

test("ambiguous roots and unsupported loose files report actionable errors", async () => {
  const first = directoryEntry("First", [[]]);
  const second = directoryEntry("Second", [[]]);
  const zip = new File(["zip"], "game.zip");
  const loose = new File(["data"], "LOGDIR");

  await assert.rejects(dropGame(transfer([first, second])), /one game folder or one ZIP/i);
  await assert.rejects(
    dropGame(transfer([first, null], { fallbackItems: [undefined as never, zip] })),
    /one game folder or one ZIP/i,
  );
  await assert.rejects(
    dropGame(transfer([null], { fallbackItems: [loose] })),
    /Use Add game → Game folder/,
  );
  await assert.rejects(
    dropGame(transfer([null, null], { fallbackItems: [loose, new File(["data"], "WORDS.TOK")] })),
    /Use Add game → Game folder/,
  );
});

test("folder traversal rejects files beyond the import bounds", async () => {
  const huge = {
    isFile: true,
    isDirectory: false,
    name: "VOL.0",
    file(success: (file: File) => void): void {
      queueMicrotask(() => success({ name: "VOL.0", size: 64 * 1024 * 1024 + 1 } as File));
    },
  } satisfies EntryLike;
  const root = directoryEntry("Game", [[huge], []]);

  await assert.rejects(dropGame(transfer([root])), /64 MB per-file limit/);
});

test("disk image drops accept several native entries and fallback handles", async () => {
  const a = fileEntry("first.img", "disk");
  const b = fileEntry("second.td0", "disk");
  for (const data of [
    transfer([a, b]),
    transfer([], { files: [new File(["disk"], "first.img"), new File(["disk"], "second.td0")] }),
  ]) {
    const dropped = await dropGame(data);
    assert.equal(dropped.kind, "folder");
    if (dropped.kind === "folder")
      assert.deepEqual([...dropped.files.keys()], ["first.img", "second.td0"]);
  }
});

test("a disk file handle survives a browser entry that cannot read detached files", async () => {
  const disk = new File(["disk"], "original.img");
  const entry: EntryLike = {
    isFile: true,
    isDirectory: false,
    name: disk.name,
    file(_success, failure) {
      failure?.(new DOMException("Detached entry"));
    },
  };
  const dropped = await dropGame(transfer([entry], { fallbackItems: [disk] }));
  assert.equal(dropped.kind, "folder");
  if (dropped.kind === "folder") assert.equal(dropped.files.get(disk.name), disk);
});
