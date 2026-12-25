import assert from "node:assert/strict";
import {
  prepareWorkspaceAction,
  type WorkspaceAction,
} from "../app/src/studio/workspace/workspaceGuided.ts";
import type { GuidedContext, PreparedGuidedOperation } from "../src/authoring/guidedProject.ts";
import type { ProjectContent } from "../src/authoring/projectContent.ts";
import {
  compileProjectDocuments,
  readProjectDocuments,
} from "../src/authoring/projectDocuments.ts";
import { prepareProjectEdit } from "../src/authoring/projectEdit.ts";
import { ProjectHistory } from "../src/authoring/projectHistory.ts";
import { ProjectModel, type ProjectProposal } from "../src/authoring/projectModel.ts";
import { createStarterProject, type StarterKind } from "../src/authoring/starterProject.ts";
import { openContainer } from "../src/container/container.ts";
import { sha256Hex } from "../src/crypto.ts";
import { parseWordsTok } from "../src/logic/words.ts";
import { PROFILES, type AgiProfile } from "../src/runtime/profile.ts";
import type { GameContainer } from "../src/types.ts";

type Outcome = PreparedGuidedOperation | { readonly ok: false; readonly message: string };

/** Changes go into this game the way they do in Create: prepared, checked as a whole, recorded. */
export class GuidedGame implements GuidedContext {
  readonly model: ProjectModel;
  readonly profileId: AgiProfile["id"];
  private readonly history = new ProjectHistory(sha256Hex);
  private time = 0;

  constructor(input: {
    readonly documents: Readonly<Record<string, ProjectContent>>;
    readonly files: Readonly<Record<string, Uint8Array>>;
    readonly profileId: AgiProfile["id"];
  }) {
    this.profileId = input.profileId;
    const build = compileProjectDocuments(input);
    this.model = new ProjectModel({ documents: input.documents, build, digest: sha256Hex });
    this.record("Start");
  }

  get documents() {
    return this.model.capture().documents();
  }
  /** The files of the last game that built. */
  get files() {
    return Object.fromEntries(this.image().files());
  }
  get built() {
    return this.image().documents();
  }

  text(key: string): string {
    const content = this.documents[key];
    assert.ok(typeof content === "string", `${key} must be text`);
    return content;
  }

  /** Typed by hand. What does not build stays in the documents; the last game that built stays. */
  write(changes: Readonly<Record<string, ProjectContent | null>>): void {
    const list = Object.entries(changes).map(([key, content]) => ({ key, content }));
    this.submit(this.model.propose(this.model.capture(), "Typing", list));
    this.record("Typing");
  }

  prepare(action: WorkspaceAction): Outcome {
    return prepareWorkspaceAction(this.model.capture(), this.profileId, action);
  }

  /** A form's action, or what a form prepared. The game must take it. */
  add(form: WorkspaceAction | Outcome): PreparedGuidedOperation {
    const prepared = "ok" in form ? form : this.prepare(form);
    assert.ok(prepared.ok, prepared.ok ? "" : prepared.message);
    const { label, changes } = prepared;
    const edit = this.submit(this.model.propose(this.model.capture(), label, changes));
    assert.equal(edit.status, "ready", JSON.stringify(edit.diagnostics));
    this.record(label);
    return prepared;
  }

  undo(): void {
    this.move(this.history.undo(this.model));
  }
  redo(): void {
    this.move(this.history.redo(this.model));
  }

  container(): GameContainer {
    return openContainer(this.image().files(), { profile: PROFILES[this.profileId] });
  }
  words(): Map<string, number> {
    return new Map(
      parseWordsTok(this.image().files().get("WORDS.TOK")!).map(({ word, id }) => [word, id]),
    );
  }

  private image() {
    return this.model.capture().lastAdmissibleBuild!;
  }
  private move(action: ReturnType<ProjectHistory["undo"]>): void {
    assert.ok(action, "History has a step to go to");
    this.submit(action.proposal, "version");
    this.history.accept(action);
  }
  private submit(proposal: ProjectProposal, returning?: "version") {
    const { model, profileId } = this;
    const edit = prepareProjectEdit({ model, proposal, profileId, policy: { returning } });
    model.apply(edit.application);
    return edit;
  }
  private record(label: string): void {
    this.history.record(this.documents, {
      label,
      origin: "guided",
      author: "creator",
      time: this.time++,
    });
  }
}

/** A seed game with its LOGICs and PICTUREs as text. */
export function starterGame(
  kind: StarterKind = "starter",
  parts: Readonly<Record<string, ProjectContent>> = {},
): GuidedGame {
  const project = createStarterProject(kind);
  const files = Object.fromEntries(project.files());
  const sources: Record<string, string> = {};
  for (const [num, source] of project.sources.logics) sources[`logic:${num}`] = source;
  for (const [num, source] of project.sources.pictures) sources[`picture:${num}`] = source;
  const { profileId, bindings } = project;
  const read = readProjectDocuments({ files, profileId, sources, bindings });
  assert.deepEqual(read.diagnostics, [], "the seed's own documents must read cleanly");
  return new GuidedGame({ files, profileId, documents: { ...read.documents, ...parts } });
}
