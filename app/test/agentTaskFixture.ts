/** A small game with a scripted provider: the real clients run, and every request is captured. */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { providerSse } from "../../test/provider-stream.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import type { openOwnedProjectSession } from "../src/project/projectSessionCore.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";
import type { ProjectContent } from "../../src/authoring/projectContent.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createContainer } from "../../src/container/container.ts";
import { requireProjectId, type ProjectId } from "../../src/gameIdentity.ts";
import {
  authoringFingerprint,
  commitProject,
  loadAuthoredGameWithHistoryLifetime,
  saveAuthoredGameWithLifetime,
} from "../src/project/gameStorage.ts";
import { waitUntil } from "./async.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";

export type Provider = "anthropic" | "openai" | "gemini";
export const PROVIDERS: readonly Provider[] = ["anthropic", "openai", "gemini"];
export const MODELS: Record<Provider, string> = {
  anthropic: "claude-opus-5-5",
  openai: "gpt-6-sol",
  gemini: "gemini-4-neon",
};

let games = 0;

/** Room 1 with a picture. */
export function newGame(extra: Record<string, ProjectContent> = {}): CachedGameData {
  const documents = {
    "logic:0": "return;",
    "logic:1": "return;",
    "picture:1": "vis 1\nfill 0,0\nend\n",
    words: '[["look",1]]',
    ...extra,
  };
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  return {
    projectId: requireProjectId(`agent-task-game-${++games}`),
    title: "Test",
    authoredAt: "",
    files: Object.fromEntries(compiled.files()),
    words: [["look", 1]],
    workspace: writeProjectWorkspace(documents),
    library: {
      version: 1,
      source: "authored",
      revision: compiled.build.identity.revision,
      validation: { status: "ready", message: "Ready" },
    },
  };
}
const admission = {
  admit: async () =>
    ({ status: "committed", expected: null, current: null, patchGeneration: 1 }) as const,
};

export interface NewGame {
  readonly builtIn?: boolean;
  readonly parts?: Record<string, string>;
}

/** Browser storage and locks as one page after another sees them. */
export function installBrowser() {
  installWebLocksFixture();
  const records = installIndexedDbFixture();
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  let pages = 0;
  const opened: ReturnType<typeof openProjectSession>[] = [];
  const visit = async (projectId: ProjectId) => {
    const stored = await loadAuthoredGameWithHistoryLifetime(projectId);
    return {
      data: stored!.data,
      lifetime: stored!.lifetime!,
      admission: { runToken: `page-${++pages}`, ...admission },
    };
  };
  return {
    records,
    tasks: () => [...records.keys()].map(String).filter((key) => key.startsWith("agent-task/")),
    /** Store a new game; a built-in one becomes a remix with its first change. */
    async addGame({ builtIn = false, parts = {} }: NewGame = {}): Promise<ProjectId> {
      const { projectId, authoredAt: _none, ...game } = newGame(parts);
      const library = builtIn
        ? { ...game.library!, source: "catalog" as const, catalog: { id: "garden", version: "1" } }
        : game.library!;
      assert.ok(await saveAuthoredGameWithLifetime(projectId, { ...game, library }));
      return projectId;
    },
    /** Open a stored game in this page, which closes the session it had for that game. */
    async open(projectId: ProjectId) {
      const session = openProjectSession(await visit(projectId));
      opened.push(session);
      return session;
    },
    /** Open the game in one more tab: a page of its own beside this one. */
    async openTab(projectId: ProjectId) {
      const page = (await import(`../src/project/projectSessionCore.ts?tab=${++pages}`)) as {
        openOwnedProjectSession: typeof openOwnedProjectSession;
      };
      return page.openOwnedProjectSession(await visit(projectId), {
        commit: commitProject,
        fingerprint: authoringFingerprint,
      });
    },
    /** The page is gone at once: its locks fall free, and nothing it held in memory is saved. */
    async crash() {
      const kept = [new Map(records), new Map(values)] as const;
      for (const session of opened.splice(0)) session.dispose();
      await waitUntil(
        async () => (await navigator.locks.query()).held!.length === 0,
        "the closed page still holds a lock",
      );
      for (const [store, before] of [
        [records, kept[0]],
        [values, kept[1]],
      ] as const) {
        store.clear();
        for (const [key, value] of before) (store as Map<unknown, unknown>).set(key, value);
      }
    },
  };
}

/** Room 1 with a picture; saves succeed at once and `saved()` returns the last one. */
export function openGame(initial?: CachedGameData) {
  let saved: CachedGameData | undefined = initial;
  const session = openProjectSession({
    data: initial ?? newGame(),
    lifetime: "test",
    admission: { runToken: "test", ...admission },
    async write(request) {
      saved = { ...structuredClone(request.data), projectId: request.projectId, authoredAt: "" };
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
  /** The creator changes a part by hand. */
  const edit = (key: string, content: string) =>
    session.submit({
      proposal: session.model.propose(session.model.capture(), "Typing", [{ key, content }]),
      label: "Typing",
      origin: "logic",
      author: "creator",
    });
  return { session, edit, saved: () => saved };
}

interface Call {
  readonly name: string;
  readonly input: Record<string, unknown>;
}
/** One scripted answer: words, tool calls, or a way to fail. */
export type Step =
  | string
  | Call
  | readonly Call[]
  | { readonly status: number; readonly body?: unknown }
  | { readonly reply: Record<string, unknown> }
  | "CUT"
  | "OFFLINE"
  | "WAIT"
  /** What the creator does while the model thinks about its next answer. */
  | (() => Promise<unknown>);

export const write = (room: number, source: string): Call => ({
  name: "write_logic",
  input: { room, source },
});
/** OpenAI answers that its model declines the request. */
export const declined = (reason: string): Step => ({
  reply: {
    id: "declined",
    output: [
      { type: "message", role: "assistant", content: [{ type: "refusal", refusal: reason }] },
    ],
    usage: { input_tokens: 0, output_tokens: 1 },
  },
});
export const finish: Call = { name: "finish", input: { testReasons: null } };

function replyOf(provider: Provider, id: string, content: string | readonly Call[], cost: number) {
  const calls = typeof content === "string" ? [] : content;
  const text = typeof content === "string" ? content : undefined;
  if (provider === "openai")
    return {
      id,
      output: text
        ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }]
        : calls.map((call, index) => ({
            type: "function_call",
            call_id: `${id}-${index}`,
            name: call.name,
            arguments: JSON.stringify(call.input),
          })),
      usage: { input_tokens: 0, output_tokens: cost },
    };
  if (provider === "gemini")
    return {
      candidates: [
        {
          content: {
            role: "model",
            parts: text
              ? [{ text }]
              : calls.map((call) => ({ functionCall: { name: call.name, args: call.input } })),
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 0, candidatesTokenCount: cost },
    };
  return {
    id,
    type: "message",
    role: "assistant",
    stop_reason: text ? "end_turn" : "tool_use",
    content: text
      ? [{ type: "text", text }]
      : calls.map((call, index) => ({
          type: "tool_use",
          id: `${id}-${index}`,
          name: call.name,
          input: call.input,
        })),
    usage: { input_tokens: 0, output_tokens: cost },
  };
}

/** Answer each request with the next step; `outputTokens` prices a reply. */
export function scriptProvider(
  t: TestContext,
  provider: Provider,
  steps: Step[],
  { outputTokens = 1 }: { outputTokens?: number } = {},
) {
  const requests: Record<string, unknown>[] = [];
  const headers: Headers[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    headers.push(new Headers(init.headers));
    let step = steps.shift();
    for (; typeof step === "function"; step = steps.shift()) await step();
    if (step === undefined) throw new Error("The script has no more replies.");
    if (step === "OFFLINE") throw new TypeError("Failed to fetch");
    if (step === "WAIT")
      return await new Promise<Response>((_resolve, reject) =>
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason as Error)),
      );
    if (typeof step === "object" && "status" in step)
      return new Response(JSON.stringify(step.body ?? { error: { message: "No." } }), {
        status: step.status,
        headers: { "content-type": "application/json", "retry-after-ms": "1" },
      });
    const sent =
      typeof step === "object" && "reply" in step
        ? step.reply
        : replyOf(
            provider,
            `r${requests.length}`,
            typeof step === "string" ? step : "name" in step ? [step] : step,
            outputTokens,
          );
    const body = step === "CUT" ? "" : providerSse(provider, sent);
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  return {
    requests,
    headers,
    steps,
    /** The conversation part of a request, as text. */
    conversation: (index: number) => {
      const body = requests.at(index)!;
      return JSON.stringify(body["messages"] ?? body["input"] ?? body["contents"]);
    },
  };
}
