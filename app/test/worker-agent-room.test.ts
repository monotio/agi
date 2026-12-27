import { compilePictureSource } from "../../src/picture/source.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { WorkerQueryTimeoutError } from "../src/engine/workerQueries.ts";
import { createMainProjectAdmission } from "../src/engine/mainProjectAdmission.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { createContainer, openContainer } from "../../src/container/container.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { AgentSession } from "../src/agent/agentSession.ts";
import {
  refreshProjectAgent,
  submitAgentState,
  validateAgentState,
} from "../src/agent/projectTurn.ts";
import { createAgentSessionState } from "../../src/agent/agentState.ts";
import { buildObjectFile } from "../../src/authoring/inventory.ts";
import { readProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { computeResourceRevision } from "../../src/authoring/resourceRevision.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok, parseWordsTok } from "../../src/logic/words.ts";
import { STANDARD_NAV_WORDS } from "../../src/template/template.ts";
import { providerSse } from "../../test/provider-stream.ts";
import { decodeTextRows } from "../src/project/gameTypes.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import type {
  WorkerControl,
  WorkerInbound,
  WorkerPresentation,
  WorkerQueryFn,
} from "../src/worker/workerProtocol.ts";

/** A game in Create, on the real worker, whose hero stands at the door of room 2. */
async function gameAtTheDoor(
  id: string,
  files: Record<string, Uint8Array>,
  documents: Readonly<Record<string, string | Uint8Array>>,
) {
  const compiled = compileProjectDocuments({ files, documents, profileId: "2.936" });
  const messages: WorkerControl[] = [];
  const frames: Extract<WorkerPresentation, { type: "frame" }>[] = [];
  let now = 0;
  const ctx = createWorkerContext({
    control: (message) => messages.push(message),
    presentation: (message) => {
      if (message.type === "frame") frames.push(message);
    },
    now: () => now,
    seedWord: () => 1,
  });
  ctx.host = createEngineHost(ctx);
  const words = compiled.files().get("WORDS.TOK");
  onWorkerMessage(ctx, {
    type: "boot",
    files: Object.fromEntries(compiled.files()),
    words: words ? parseWordsTok(words).map(({ word, id }) => [word, id]) : [],
    profile: "2.936",
    authorRooms: true,
    projectMode: "create",
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  const ack = messages.find((message) => message.type === "booted");
  assert.ok(ack?.type === "booted" && ack.projectAdmission);
  const { projectAdmission } = ack;
  let queryId = 100;
  /** While set, the game takes an update and its word about it never comes back. */
  const lost = { updates: false, id: 0, next: [] as WorkerInbound[] };
  const query = (async (type, extra) => {
    const id = ++queryId;
    const message = { type, id, ...extra } as WorkerInbound;
    if (lost.updates && type === "previewUpdate") lost.id = id;
    if (lost.id && !lost.updates) lost.next.push(message);
    onWorkerMessage(ctx, message);
    if (lost.updates && (type === "previewUpdate" || (extra && "transactionId" in extra)))
      throw new WorkerQueryTimeoutError(id, type);
    return messages.findLast((message) => "id" in message && message.id === id);
  }) as WorkerQueryFn;
  const admission = createMainProjectAdmission({
    ...projectAdmission,
    query,
    current: () => ctx.run.engine !== null,
    acceptedImage: () => session.model.capture().lastAdmissibleBuild,
  });
  const session = openProjectSession({
    data: {
      projectId: requireProjectId(id),
      title: "Room",
      authoredAt: "",
      files: Object.fromEntries(compiled.files()),
      words: [],
      workspace: writeProjectWorkspace(documents),
      roomGeneration: true,
    },
    lifetime: "test",
    admission,
    boundary: async () => {
      now += 100;
      ctx.fns.tickEngine();
    },
    async write(request) {
      return {
        commitId: request.commitId,
        workspaceId: request.workspaceId,
        candidateHash: "a",
        documents: request.documents,
        saved: {
          ...request.expected!,
          generation: request.expected!.generation + 1,
          buildId: request.buildId,
        },
      };
    },
  });
  now += 100;
  ctx.fns.tickEngine();
  const request = messages.find(
    (message) => message.type === "hostRequest" && message.op === "room",
  );
  assert.ok(request?.type === "hostRequest");
  const answer = (response: string) =>
    onWorkerMessage(ctx, {
      type: "hostAnswer",
      generation: ctx.run.generation,
      id: request.id,
      response,
    });
  return { compiled, ctx, frames, projectAdmission, query, lost, session, answer };
}

/** What the Agent answers when `files` hold its room 2. */
function roomTwoOf(files: ReadonlyMap<string, Uint8Array>): string {
  const image = openContainer(files);
  const resources = (["logic", "picture"] as const).map((kind) => ({
    kind,
    num: 2,
    data: Array.from(image.getResource(kind, 2)!),
  }));
  return JSON.stringify({ room: 2, resources });
}

test("an authored room answer joins History and keeps its parked print in every frame", async () => {
  const roomSource =
    'if (isset(f5)) { assignn(v50,2); load.pic(v50); draw.pic(v50); show.pic(); print("You stand in generated room 2."); } return;';
  const documents = {
    "logic:0": "if (v40 == 0) { assignn(v40,1); new.room(2); } call.v(v0); return;",
    words: "[]",
  };
  const { compiled, ctx, frames, projectAdmission, query, session, answer } = await gameAtTheDoor(
    "agent-room-worker",
    Object.fromEntries(createContainer().files),
    documents,
  );
  const base = session.model.capture();
  const changes = [
    { key: "logic:2", content: roomSource },
    { key: "picture:2", content: "vis 2\nfill 0,0\nend\n" },
  ];
  const candidate = compileProjectDocuments({
    files: Object.fromEntries(compiled.files()),
    documents: { ...documents, "logic:2": roomSource, "picture:2": "vis 2\nfill 0,0\nend\n" },
    profileId: "2.936",
  });
  answer(roomTwoOf(candidate.files()));
  ctx.fns.postFrame();
  assert.equal(ctx.run.engine!.modalKind, "print");
  const parked = ctx.run.engine!.getPresentation().text;
  assert.match(decodeTextRows(parked).join(" "), /You stand in generated room 2\./);
  const firstPrint = frames.length - 1;
  const result = await session.submitPreparedRoom({
    proposal: session.model.propose(base, "Built room 2", changes),
    label: "AI: Built room 2",
    author: "agent",
    origin: "agent",
    chatId: "room-task",
    messageId: "result",
  });
  assert.ok(["committed", "unchanged"].includes(result.status), JSON.stringify(result));
  assert.equal(session.history.capture().commits.at(-1)!.chatId, "room-task");
  assert.equal(session.model.capture().read("logic:2")!.content, roomSource);
  ctx.fns.postFrame();
  assert.equal(
    ctx.run.engine!.modalKind,
    "print",
    "adopting the authored bytes keeps the window parked",
  );
  for (const frame of frames.slice(firstPrint)) {
    assert.equal(frame.modal, "print");
    assert.deepEqual(frame.text, parked, `cycle ${frame.cycle} keeps the complete print surface`);
  }
  const cursor = session.history.capture().cursor;
  const lateAdmission = createMainProjectAdmission({
    ...projectAdmission,
    query,
    current: () => ctx.run.engine !== null,
    acceptedImage: () => session.model.capture().lastAdmissibleBuild,
  });
  const next = compileProjectDocuments({
    files: Object.fromEntries(candidate.files()),
    documents: { ...candidate.documents(), notes: "Edited after the live room." },
    profileId: "2.936",
  });
  const following = await lateAdmission.admit(next, []);
  assert.ok(["committed", "unchanged"].includes(following.status), JSON.stringify(following));
  ctx.run.engine!.patchResources([
    { kind: "picture", num: 2, payload: compilePictureSource("vis 3\nfill 0,0\nend\n").bytes },
  ]);
  const unowned = await lateAdmission.admit(next, []);
  assert.equal(unowned.status, "refused", "an unrelated native change cannot be rebased");
  await assert.rejects(
    () =>
      session.submitPreparedRoom({
        proposal: session.model.propose(session.model.capture(), "Conflict", [
          { key: "notes", content: "A later lesson." },
        ]),
        label: "AI: Conflict",
        author: "agent",
        origin: "agent",
        chatId: "room-task",
        messageId: "later",
      }),
    /The game changed while this room was being built\. Reopen the game, then try again\./,
  );
  assert.equal(session.history.capture().cursor, cursor);
  assert.equal(session.model.capture().read("notes"), undefined);
  session.dispose();
  ctx.fns.stopTimers();
});

test("a second try saves the room when the game took the first one and its word was lost", async () => {
  const files = Object.fromEntries(createContainer().files);
  const documents = {
    "logic:0": "if (v40 == 0) { assignn(v40,1); new.room(2); } call.v(v0); return;",
    words: "[]",
  };
  const room = { "logic:2": "return;", "picture:2": "vis 2\nfill 0,0\nend\n" };
  const { ctx, lost, session, answer } = await gameAtTheDoor("lost-word", files, documents);
  try {
    await session.ready;
    const made = { ...documents, ...room };
    answer(
      roomTwoOf(compileProjectDocuments({ files, documents: made, profileId: "2.936" }).files()),
    );
    const changes = Object.entries(room).map(([key, content]) => ({ key, content }));
    const submit = () =>
      session.submitPreparedRoom({
        proposal: session.model.propose(session.model.capture(), "Room 2", changes),
        label: "Room 2",
        author: "agent",
        origin: "agent",
      });
    lost.updates = true;
    await assert.rejects(submit, WorkerQueryTimeoutError);
    assert.equal(session.model.capture().read("logic:2"), undefined);
    lost.updates = false;
    assert.equal((await submit()).status, "committed");
    assert.equal(session.model.capture().read("logic:2")!.content, "return;");
  } finally {
    session.dispose();
    ctx.fns.stopTimers();
  }
});

for (const place of ["door", "map"] as const)
  test(`Retry after a plan edit first asks what happened to the finished room at the ${place}`, async (t) => {
    const files = Object.fromEntries(createContainer().files);
    const documents = {
      "logic:0": "if (v40 == 0) { assignn(v40,1); new.room(2); } call.v(v0); return;",
      words: "[]",
    };
    const { ctx, lost, session, answer } = await gameAtTheDoor(
      `lost-plan-${place}`,
      files,
      documents,
    );
    t.after(() => {
      session.dispose();
      ctx.fns.stopTimers();
    });
    await session.ready;
    const room = (number: number) => ({
      [`logic:${number}`]: "return;",
      [`picture:${number}`]: "vis 2\nfill 0,0\nend\n",
    });
    const made = { ...documents, ...room(2) };
    answer(
      roomTwoOf(compileProjectDocuments({ files, documents: made, profileId: "2.936" }).files()),
    );
    const submit = (number: number) =>
      session[number === 2 ? "submitPreparedRoom" : "submit"]({
        proposal: session.model.propose(
          session.model.capture(),
          "Room",
          Object.entries(room(number)).map(([key, content]) => ({ key, content })),
        ),
        label: `Room ${number}`,
        author: "agent",
        origin: "agent",
      });
    if (place === "map") await submit(2);
    const number = place === "door" ? 2 : 3;
    lost.updates = true;
    await assert.rejects(submit(number), WorkerQueryTimeoutError);
    lost.updates = false;
    const plan = JSON.stringify({ rooms: {}, facts: {}, quests: {} });
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Plan", [
        { key: "world", content: plan },
      ]),
      label: "Plan",
      author: "creator",
      origin: "guided",
    });
    const result = await submit(number);
    const first = lost.next[0];
    assert.ok(first?.type === "previewUpdateStatus" && first.transactionId === lost.id);
    assert.equal(result.status, "committed");
    assert.equal(session.model.capture().read("world")?.content, plan);
    assert.equal(session.model.capture().read(`logic:${number}`)?.content, "return;");
    assert.deepEqual(
      session.history
        .capture()
        .commits.slice(-2)
        .map(({ label }) => label),
      ["Plan", `Room ${number}`],
    );
  });

for (const end of ["Retry adds it once", "Discard leaves it out"] as const)
  test(`the game took a World map room and its word was lost: ${end}, and the next change goes in`, async () => {
    const files = Object.fromEntries(createContainer().files);
    const documents = {
      "logic:0": "if (v40 == 0) { assignn(v40,1); new.room(2); } call.v(v0); return;",
      words: "[]",
    };
    const room = (number: number) => ({
      [`logic:${number}`]: "return;",
      [`picture:${number}`]: "vis 2\nfill 0,0\nend\n",
    });
    const { ctx, lost, session, answer } = await gameAtTheDoor(
      `lost-map-word-${end.split(" ")[0]!.toLowerCase()}`,
      files,
      documents,
    );
    const submit = (number: number, kind: "submit" | "submitPreparedRoom") =>
      session[kind]({
        proposal: session.model.propose(
          session.model.capture(),
          `Room ${number}`,
          Object.entries(room(number)).map(([key, content]) => ({ key, content })),
        ),
        label: `Room ${number}`,
        author: "agent",
        origin: "agent",
      });
    const inGame = (number: number) =>
      openContainer(ctx.run.engine!.containerFiles).getResource("logic", number) !== null;
    try {
      await session.ready;
      const made = { ...documents, ...room(2) };
      answer(
        roomTwoOf(compileProjectDocuments({ files, documents: made, profileId: "2.936" }).files()),
      );
      assert.equal((await submit(2, "submitPreparedRoom")).status, "committed");
      const steps = () => session.history.capture().commits.map(({ label }) => label);
      const before = steps();

      lost.updates = true;
      await assert.rejects(submit(3, "submit"), WorkerQueryTimeoutError);
      assert.ok(inGame(3), "the game has the room");
      assert.equal(session.model.capture().read("logic:3"), undefined, "the project does not");
      assert.deepEqual(steps(), before);

      lost.updates = false;
      if (end === "Retry adds it once") {
        assert.deepEqual(await submit(3, "submit"), {
          status: "committed",
          restarted: false,
          diagnostics: [],
        });
        assert.equal(session.model.capture().read("logic:3")!.content, "return;");
        assert.deepEqual(steps(), [...before, "Room 3"], "one step, which one Undo takes back");
      }
      // The game and the project agree again, so the next change goes in.
      assert.equal((await submit(4, "submit")).status, "committed");
      assert.ok(session.model.capture().read("logic:4"));
      assert.ok(inGame(4));
      assert.equal(inGame(3), end === "Retry adds it once");
    } finally {
      session.dispose();
      ctx.fns.stopTimers();
    }
  });

/** The files of an imported game, whose own tools wrote its words and items differently. */
function importedFiles(): Record<string, Uint8Array> {
  const container = createContainer();
  const logic = "if (v40 == 0) { assignn(v40,1); new.room(2); } call.v(v0); return;";
  container.putResource("logic", 0, assembleLogic(logic, { dictionary: new Map() }).payload);
  const words = STANDARD_NAV_WORDS.flatMap((group, index) =>
    group.map((word) => ({ word, id: 20 + index })),
  );
  const longer = (bytes: Uint8Array) => Uint8Array.from([...bytes, 0]);
  container.putFile("WORDS.TOK", longer(buildWordsTok(words)));
  container.putFile("OBJECT", longer(buildObjectFile([{ name: "a key", startingRoom: 1 }])));
  return Object.fromEntries(container.files);
}

const LAMP = { mode: "merge", item: { id: null, name: "a lamp", location: "room", room: 2 } };
const LOOK = { words: ["look"], groups: null, ignored: null };
for (const [adds, calls] of [
  ["no word or item", []],
  ["only words that it has", [["write_words", LOOK]]],
  ["a word", [["write_words", { ...LOOK, words: ["lamp"] }]]],
  ["an item", [["write_objects", LAMP]]],
] as const)
  test(`the room that AI makes for an imported game is in the game and in the project alike (it adds ${adds})`, async (t) => {
    const files = importedFiles();
    const { documents } = readProjectDocuments({ files, profileId: "2.936" });
    const { ctx, session, answer } = await gameAtTheDoor("imported-room", files, documents);
    try {
      await session.ready;
      let replies = 0;
      const call = ([name, input]: readonly [string, unknown], index: number) => ({
        type: "function_call",
        call_id: `call-${replies}-${index}`,
        name,
        arguments: JSON.stringify(input),
      });
      t.mock.method(globalThis, "fetch", async () => {
        const output =
          ++replies === 1
            ? [
                ["write_logic", { room: 2, source: "if (isset(f5)) { load.pic(v0); } return;" }],
                ["write_picture", { room: 2, source: "vis 3\nfill 0,0\nend\n" }],
                ...calls,
              ]
            : [["finish", { testReasons: null }]];
        const reply = { id: `${replies}`, output: (output as [string, unknown][]).map(call) };
        return new Response(providerSse("openai", reply), {
          headers: { "Content-Type": "text/event-stream" },
        });
      });
      const author = new AgentSession(
        { provider: "openai", apiKey: "placeholder", model: "gpt-6-sol" },
        () => {},
        createAgentSessionState(),
      );
      const base = refreshProjectAgent(session, author.state, "2.936");
      const response = await author.handle({ op: "room", context: { room: 2, from: 1 } });
      const changes = validateAgentState(base, author.state, "2.936", true);
      answer(response);
      const result = await submitAgentState({
        session,
        base,
        state: author.state,
        profileId: "2.936",
        label: "Room 2",
        room: { changes, atDoor: true },
      });
      assert.equal(result?.status, "committed");
      const project = session.model.capture().lastAdmissibleBuild!;
      const running = computeResourceRevision(Object.fromEntries(ctx.run.engine!.containerFiles));
      assert.equal(running, project.identity.revision);
      const words = parseWordsTok(project.files().get("WORDS.TOK")!);
      assert.equal(
        words.some(({ word }) => word === "lamp"),
        adds === "a word",
      );
      if (adds === "no word or item")
        for (const name of ["WORDS.TOK", "OBJECT"])
          assert.deepEqual(project.files().get(name), files[name], `${name} stays as it was`);
    } finally {
      session.dispose();
      ctx.fns.stopTimers();
    }
  });
