# Architecture

How the engine, the worker, the app and the editors fit together, and where each part lives. The
[working agreements](../AGENTS.md#architecture-rules) hold the rules, and
[Contributing](../CONTRIBUTING.md) the setup and commands.

## Where things live

| Directory                                                                 | Responsibility                                                                      |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `src/runtime/`                                                            | Interpreter, profiles, input, objects, sound timing and saves                       |
| `src/container/`, `src/logic/`, `src/picture/`, `src/view/`, `src/sound/` | AGI binary formats, compilers, readers and rendering                                |
| `src/agent/`                                                              | Authoring tools, prompts, command help and isolated playtests                       |
| `src/studio/`, `app/src/studio/`                                          | Workspace editors, loaded on first use in Create                                    |
| `app/src/`                                                                | The browser app: Vue shell, engine worker, storage and ZIPs                         |
| `games/`                                                                  | Original adventure briefs and the tutorial                                          |
| `scripts/`                                                                | Language server, media, deploy, sheet conversion, walkthrough and interpreter tools |
| `test/`, `app/test/`, `app/e2e/`                                          | Engine, adapter and browser verification                                            |
| `evals/`                                                                  | Stored bad cases, evaluation runners and benchmark results                          |
| `src/authoring/`                                                          | ProjectModel, documents, workspace, History codecs and project language bindings    |
| `src/creative/`                                                           | Image preparation and reference operations                                          |
| `src/template/`, `src/games/`                                             | Template parsing, original games and release identities                             |
| `src/vocabulary.ts`                                                       | Shared labels, explanations and action help                                         |
| `app/src/studio/workspace/`                                               | Parts list, editor docks, LOGIC, WORDS, SOUND and workspace controls                |

The engine in `src/` has no runtime dependencies and runs unchanged in the
browser, a Web Worker and Node; platform access is injected through adapters.

`src/authoring/projectModel.ts` holds `ProjectModel`, the authoritative document
set. Its compiled container is a derived playable image. The running Create
project's `ProjectSession` owns that model, edit History and autosave. Editors
borrow the session and submit proposals through one queue for validation, History
and autosave. History records immutable commits with content-addressed blobs.
Undo and Redo submit changes through the same queue. Changes to the running game
also need worker admission. A validated edit that needs a new execution boundary remains saved in
the model and History while MAIN runs the previous image. `pendingRestart` names
the reason and action; `restartWithChanges()` validates the complete current
image before replacing the Engine, and `reenterRoom()` admits it at the same
strict idle boundary as explicit updates before running real room-entry semantics.
The workspace flush barrier drains editor submissions and awaits the session's
IndexedDB acknowledgement. Edits arriving during either await are included until
the queue and durable owner are both settled; continuous typing can extend that
barrier. A refused edit identifies its document and retains its draft. Retry has
the same success contract. Exit, project replacement and version naming await
this barrier for writable sessions. Stale sessions can reload or leave; removed
sessions can leave without writing. Download attempts the barrier and can offer the admitted project
with a limitations report after a failure. Discard and exit deliberately retires
pending editor work. Discard and exit and Back to game stay disabled while Retry is pending.
A named version contains the visible documents, including invalid source, while
the playable image remains the last admissible build. Restore, Undo and Redo keep
their busy guards. They return to a version the project already had, so nothing asks and no
use of a part stops them; a game that cannot follow keeps running until its restart. **Undo this**
beside an Agent message takes back that one change by the same rule. A step of an unsaved edit names
the version it was made on, so Undo and Redo walk edits and versions in one order, and a return to a
version puts the edits back as they stood on it. An edit made while a version is on its way comes
after that version, unless the two meet in one part: then it comes before. Its step takes the
version's change along, so no step brings back a part without a change that the game holds. A new
version ends Redo, whoever made it. Undo and Redo step over an edit that waits for a choice. The
steps live in memory: after a reopen, an unsaved edit counts as one step, later than every version
made before. **Discard changes** removes the stored edits and keeps them in its step. It asks first only
where no step can hold them: an edit left by a closed tab, or a number change that is not saved yet.

Editor buffers stay in memory until accepted and saved, or explicitly discarded.
Keep the tab open until it says Saved. Unsaved edits may be lost if the tab closes
abruptly. A browser leave warning is registered while edits are unsaved or saving;
hiding the page attempts a flush. Download unsaved edits reads current text,
resource bytes and authoring metadata directly, including SOUND tempo, without
compiling, saving or asking the worker. Download game contains accepted content.
Exit, and every start that takes the open game's place, save the project once more right before its
session closes; when that save is refused, the session stays open with the change.

The journal carries accepted project captures whose storage acknowledgement could
be interrupted. When the browser refuses it, the save starts at once instead of
waiting for a pause. Recovery validates lifetime and base, then rebuilds the accepted
image and History with an idempotent commit identity. The v1/v2 readers also retain
older captures. Journals behind a newer write retain their original bytes with
Download edits and Discard edits. Stale and removed sessions are
read-only; their existing buffers remain visible for Download unsaved edits.
Journal-producing callbacks stop before ownership is released. The IndexedDB
lifetime/deletion fence prevents old writers from recreating removed data; a
same-ID reimport starts a new lifetime.

A writing session publishes journals only after its exclusive Web Lock callback
has acquired ownership. Recovery requests that lock with `ifAvailable`, skips
live owners, and acknowledges only exact observed entries. Browsers without
`navigator.locks` open projects read-only with Download. Conditional IndexedDB
commits fence project lifetimes and generations.

One tab at a time has a project open: it holds the Web Lock `monotio_agi.edit.<projectId>`, and
a tab that opens the project posts on the `BroadcastChannel` of the same name, so that the holder
tries to save its place in Play and stores its edits before stopping the Agent and saving its
unfinished tasks. Only then does it close the session and release the lock. If the browser
refuses an edit or a task, or AI is still making a room, the holder answers that it keeps the
project and the other tab opens nothing. A failed save of play progress alone does not block
the other tab. The opening tab waits three seconds at most, so a tab that hangs keeps no
project shut, and the conditional commits still guard every save (`app/src/project/projectOwner.ts`).

Installed games store only their conversation. Each page journals its newest
unacknowledged chats in browser storage before the IndexedDB write, under a key it
owns through the same Web Lock, and removes the journal when the write commits.
Opening the conversation again merges journals whose pages have closed: a chat one
side changed takes that side, a longer continuation wins, and diverged chats are
both kept. Conversation saves stay separate from play progress and resource commits.

Draft saved confirms pending editor drafts are stored; Saved confirms project
document storage, independently of play progress. Checkpoint preparation checks stored documents and returns not ready
during saving or admission. Each acknowledgement requests a fresh checkpoint;
preparation never waits for a future boundary or player input. Publication and clearing use a short
per-project lock. Resume requires the exact executable revision, lifetime and
compatible profile. An older position stays intact; Play and Create offer Start
the latest version. Play publishes progress under the current tab's writer generation.
The newest tab takes control, and each physical progress or slot write checks that generation.
Create captures the Play moment before it executes and uses temporary progress and save slots.
From my game, Back and returning to Play open that moment on the files it was captured with, then
take the current files where it stands. Play starts the room again when the changes show only there,
and a room that cannot take the files where it stands starts again too. A removed part that the
moment still needs, or another interpreter profile, offers Restart.
On upgrade from 1.1, supported legacy progress loads automatically into the
current physical storage identity. Autosaves, slots and maps use project lifetime
or installed-release identities; the current resume pointer is `resumeTarget`.
Legacy records and the old `lastGame` pointer remain separately readable, so
old-tab writes cannot replace current progress. Home binds progress from the
body and lifetime; History blobs load when opened.
A rejected History read keeps the original data available through raw Download.
Its advisory rejection cache is scoped to lifetime and generation and clears
when validation succeeds.

Restart and re-entry publish the running identity only after worker acknowledgement. Re-entry
preserves global state through `new.room`; room LOGIC controls subsequent actor
placement and side effects. An Update that restarts a room with the game's own state
continues in the open rewind segment, as the changed image and a room entry
(`restartInSegment`, `app/src/worker/hostRequests.ts`). The entry's first pass runs with the Update,
also while the game is paused, so the page and the timeline show the new room from the start. Every
other action opens a segment with the admitted image, retaining the preceding run and its queued
recording batches.

A game that stops on an error ends its segment at the last moment outside the pass that threw
(`historyStop`, `app/src/worker/history.ts`), so the timeline plays to its end, and a rewind keeps
that moment for Undo rewind. When an Update starts a room that stops at once, the room entry leaves
the timeline with its pass, and the changed files stay.

The timeline keeps an Update by the resources and project parts it changed, against what its
segment recorded before it. `app/src/worker/recordedImage.ts` writes that short form and rebuilds
the game from it, for a replay from the start and from the middle alike, and checks the project's
identity there: a damaged Update stops its own segment, and the rest of the timeline still plays.
An Update is kept whole when a resource or part disappears or more than 256 resources change.
A later release must rebuild the same files, so it packs volumes as
`app/test/formats/history-1.3.6-update.json.gz` pins.

Inside `app/src/`, `main.ts` mounts `App.vue`, the shell's root component, and
each folder holds one responsibility:

| Folder           | Responsibility                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `engine/`        | The main thread's side of the engine: worker link, queries, lifecycle, `useEngine.ts`      |
| `worker/`        | The engine worker: its entry, the message protocol, dispatch, clock and host               |
| `play/`          | The Play screen: stage, keyboard and touch input, prompts and presentation                 |
| `render/`        | Frame composition: the EGA palette, the 8×8 font and the 320×200 compositor                |
| `three/`         | GPU presentation and CRT effects                                                           |
| `audio/`         | Sound output on the main thread                                                            |
| `inspector/`     | The AGI inspector: its dock, overlay, coordinate mapping and layer picking                 |
| `history/`       | The always-on recording, its storage and the transport bar under the stage                 |
| `walkthrough/`   | Walkthrough playback and the replay driver the browser tests use                           |
| `saves/`         | A player's progress: save slots, autosaves and their thumbnails                            |
| `project/`       | The stored project: bodies, identities, metadata and the transactions every write takes    |
| `archive/`       | ZIP formats: project archives, published games and `HISTORY.JSON`                          |
| `library/`       | The game library: folder, ZIP and disk imports, catalog, previews and profile choice       |
| `home/`          | The Home screen: the shelf, its cards and the create panel                                 |
| `shell/`         | Page chrome, modes, commands, keyboard focus, Create workspace, Settings, Help and routing |
| `settings/`      | AI provider, model and key settings                                                        |
| `authoring/`     | The agent's panels, the controller that runs AI turns, and recorded game tests             |
| `agent/`         | Provider sessions, conversation transport and worker bridge; the stack loads on AI use     |
| `references/`    | Reference art the player supplies for the agent to encode                                  |
| `world/`         | The World map: Create's tab, Play's window, the room graph and the room's card             |
| `studio/`        | Workspace editors, loaded on first use in Create                                           |
| `lessons/`       | Workspace lessons tied to catalog releases                                                 |
| `ui/`, `styles/` | Base controls, design tokens and global stylesheets                                        |
| `types/`         | Ambient declarations                                                                       |

## How it fits together

Three boundaries carry every feature. The Vue shell on the main thread owns the
page; the engine worker owns the interpreter and its clock; the engine in
`src/` is plain TypeScript with no platform access. The AI authoring stack
loads on demand: `authoringLoader.ts` imports it on the first AI action.
The debugger attaches to MAIN in Create while an enabled breakpoint can stop the
running game, also when a game with saved breakpoints opens. The dots on the
screen are the truth: one loop in `workspaceDebug.ts` gives the game the whole
list again after every changed dot, Update, restart or refusal, and lets go of
the game when nothing is left to stop at. A breakpoint on a line that the game
does not have yet waits for the Update that brings it. Runs without breakpoints
keep the debugger lazy, and the rewind timeline records only play without the
debugger. Breakpoints and Disable breakpoints are remembered per project. A stop
holds project admission through steps; Continue releases queued edits at the
next safe boundary and rebinds the source maps and breakpoints. Isolated test
sessions remain helpers for offline tests.

```mermaid
flowchart LR
  subgraph shell["Main thread: Vue shell (app/src)"]
    link["engine/useWorkerLink.ts"]
    present["play/usePresentation.ts → three/AgiStage.ts"]
    commit["project/projectSession.ts"]
    authoring["authoring/useAuthoringController.ts"]
    loader["agent/authoringLoader.ts"]
  end
  subgraph lazy["Authoring stack, loaded on first use"]
    stack["agent/authoringStack.ts"]
  end
  subgraph worker["Engine worker (app/src/worker)"]
    dispatch["dispatch.ts"]
    cycle["cycle.ts"]
    presentation["presentation.ts"]
    hostRequests["hostRequests.ts"]
  end
  subgraph engine["src/: zero-dependency engine"]
    runtime["runtime/engine.ts"]
    formats["container, logic, picture, view, sound"]
  end
  link -->|WorkerInbound| dispatch
  presentation -->|frame| link
  hostRequests -->|hostRequest| link
  link -->|hostAnswer| dispatch
  commit -->|previewUpdate| dispatch
  authoring --> loader
  loader -.->|"import()"| stack
  link --> present
  dispatch --> runtime
  cycle --> runtime
  runtime --> formats
  style lazy stroke-dasharray: 5 5
```

**A keypress becomes a frame**

1. `App.vue` listens for `keydown` and hands it to `play/useGameKeys.ts`, which maps it to an AGI key code.
2. `play/useInputController.ts` posts `{ type: "key" }`, a `WorkerInbound` message (`worker/workerProtocol.ts`).
3. `worker/engine.worker.ts` passes it to `worker/dispatch.ts`, and `worker/input.ts` queues it.
4. `worker/cycle.ts` ticks at 60 Hz and calls `Engine.tick()` (`src/runtime/engine.ts`), which drains the queue through the host (`worker/host.ts`) into `src/runtime/inputQueue.ts` and runs logic 0.
5. `worker/presentation.ts` posts the screen as a `frame` message, transferring its buffers.
6. `engine/useWorkerLink.ts` receives it, and `play/usePresentation.ts` composites it (`render/composite.ts`) onto the GPU stage (`three/AgiStage.ts`).

**A conversation becomes an answer or edit**

1. `agent/AgentDrawer.vue` places one `AgentPanel.vue` in Play, Create or the blank stage. Closing it or changing modes retains its draft and read position.
2. `useAuthoringController.getConversationAgent` supplies the game’s shared agent (`createWorkspaceAgent`). Saved projects use their `ProjectSession`; installed editions use a detached conversation adapter.
3. Its `submit` captures request authority and identities before calling the provider. Play and prepared inspection requests use `ASK_TOOLS`; ordinary Create requests can read or propose changes with `WORKSPACE_AGENT_TOOLS`.
4. Native reads retain captured result payloads. Complete change sets go through `ProjectSession` admission and History; the conversation never writes resources through a second owner.
5. Conversation storage failures retain the answer and expose Retry save. `agentNavigation.ts` checks identities when a result opens its native editor; older results retain their own preview.

AI settings wait for conversation startup. The controller rechecks the current
owner before accepting a change; a synchronous commit saves settings before
publishing the runtime configuration. A task that runs keeps its model until it
pauses: a conversation changes models only between two requests, never while a
reply or its tool results are due. Each request reads the saved key itself.

An edit confined to the plan (`world`) and game tests (`tests`) takes one History step.
The page prepares a plan change locally so the last admissible image and recovery journal
include the same plan. Only a different playable build needs the running game, for example
when discarding a draft makes an earlier edit playable. A Launch supplied with Update
does not by itself require a worker command.
Launch edits and the World map use `ProjectSession.editPlan`: an edit is a function that runs on
the plan which the project has when its turn comes, so the page keeps no copy of the plan, and room
and code drafts stay separate. The map takes a free room number there, and compares a text with what
it said when typing began. When another change took the same text, the field keeps what was typed and
the creator chooses. The Agent reads the plan from the project when its turn begins (`project` in
`AgentRuntimeDeps`), so its session never holds a plan for an export, a rewind or **Resume here**.
A rewind, in Create and in Play, takes the native sources from the timeline and keeps the plan of
the saved project.
The next Update can carry those documents to the worker without restarting a stopped game
when the build and resource revision are unchanged. Explicit Launch and re-entry still
go through the worker.

Game tests are project documents about a game. Saving, editing or deleting a test records History,
Undo and autosave without sending a worker command or changing game admission. Validate test
structure at save; rooms, command words and objects may be added later, and a run names missing
references. Tests never block game edits. Deleting a room deletes the tests that use it in the same
Undo step. Agent test changes compare base and candidate by name, then apply only changed,
added or removed names over the current document. Later commits win for a shared changed name;
History and Undo retain the earlier version. Exports read the committed tests document; Agent test
runs apply the same merge to the Agent's proposed tests first.

**Room generation answers the interpreter**

1. When the project's room-generation setting is on, `new.room` calls the `prepareRoom` host hook (`Engine.newRoom`); `worker/host.ts` asks for a room only when the room has no logic yet. Create with AI turns the setting on by default. Other games start with it off, and every import does, whatever the file says. The creator can switch it in Home or Create game Details.
2. `worker/hostRequests.ts` posts a `hostRequest` and parks the interpreter; the worker keeps serving other messages.
3. `authoring/useAuthoringController.ts` loads the authoring stack and hands the request to `AgentSession` (`agent/agentSession.ts`), which forks the game state.
4. The provider conversation (`agent/llmClient.ts`) calls tools through `executeAgentToolAsync` (`src/agent/tools.ts`), which refuses any tool outside the session's allowlist.
5. Each tool validates what it writes: logic goes through the assembler (`src/logic/assembler.ts`), pictures and views through their compilers, and the `finish` tool runs the tests last, as Apply would leave them, against all prepared edits and pending proposals. A turn that hands over no documents keeps its answer without a handover check or test status. That check belongs to the Agent handover: creator approval, partial approval and test saves never rerun it, and proposal labels never become finish notes. The handover of a new game connects every planned exit. A later one connects the exits that the change added or turned, those of a room whose LOGIC it wrote and those into a room that it built (`exitIsDue`); an exit that the creator planned elsewhere to an unbuilt room waits on the map. With AI rooms off no LOGIC can lead to a missing room, so an exit of the creator to one waits there too. A finished room also passes the check of the project at `finish`, so the model mends what the project would refuse. The Agent may finish with red tests when its `testReasons` give every failing test a reason; its result and reply start with the test status, followed by each `test: reason` as written, which review shows again. The Agent never weakens a test on its own; a test change the creator asks for is proposed, `testReasons` say why each existing test changed, and review shows the test before and after. Existing test edits or deletions need the creator's Apply even when changes apply automatically. Direct room and power-up turns refuse those edits and keep game edits available. Creator test and game writes remain free.
6. The gate: an open project first saves what it holds (`flush` in `project/projectSessionCore.ts`), so the model is asked nothing while storage refuses an earlier change. `turnBaseGuard` (`authoring/useAuthoringController.ts`) records the revision the turn builds on, and `requireSaved` (`project/projectTransaction.ts`) refuses the turn before it spends if the stored project moved on, and without an open project again before its room lands. A room from the World map needs an open project and is refused without one. A room at the hero's door also waits, before anything is spent, while the game does not have the project's last change: Undo lets the room in, and Discard lets the game take the change. Test saves and test Undo leave the turn current.
7. `prepareRoomPatch` (`src/agent/roomPatch.ts`) checks the room as a whole, the answer returns in `hostAnswer`, and the worker checks it again before `Engine.patchResources` resumes `new.room`. The answer holds WORDS.TOK only when the room adds words and OBJECT only when it changes them, as the exact bytes that the project gets: a game made with other tools can spell the same content differently.
8. For an owned project, the controller validates the complete candidate through `ProjectSession`. A finished room, from the World map or at the hero's door, goes in beside what the creator changed since the turn began (`submitAgentState` in `agent/projectTurn.ts`). Tests merge by name, LOGIC, PICTURE and Notes line by line, and the plan, bindings, music and images entry by entry, as unsaved edits do (`mergePart`). The Launches of a room merge as one list, and the room waits when both changed the same list. When both changed the same lines of a LOGIC, PICTURE or Notes, or the same VIEW, SOUND, Words or Objects, or the same merged entry outside the plan, the creator's version stays and the room waits on its card with Retry and Discard. When both started to use the same flag or variable, by name or by number, a room from the World map moves its own to a free number (`apartFromCreator`), in its name and in the tests that it adds. Tests and Launches that were there stay as they are, and the free number is none of theirs. The room waits when it has the number itself in a LOGIC, a Launch or a text, when both named the same new resource, and at the hero's door, where the game has its LOGIC already. So does a room that no longer fits the project, and a room at the door when Undo or Redo changed the game's bytes, because the running game goes on with the bytes it has. Retry checks the finished room against the project of that moment and never asks the model again. AI settings and a history version still refuse a project that changed. After the room answer resumes the worker, `mainProjectAdmission.ts` verifies the exact landed resource revision before recording one History commit and saving the background task chat. A room from the World map that storage refuses is in the game like any other change: the bar says so with Retry, and Undo takes the room out. If the game's reply is lost, the page asks for that transaction's result by ID before the next admission. Retry can then record the room once even after a plan edit. After Discard the next change goes in over it. Exit keeps the chat of a stopped or discarded World map room in the open project. When the project cannot take a room that the game has already, the controller tries once more by itself and then keeps the finished room on the card with Retry and Discard while the game waits (`keepAnsweredRoom`). The Agent's own state takes the room only from the project. Detached compatibility services retain `writeOverSaved` and `confirmSaved`.

**A PICTURE edit becomes bytes**

1. `useStudioDocument.ts` opens the picture as annotated source (`src/studio/pictureDocument.ts`): items are comment blocks, so annotations leave the bytes unchanged.
2. A gesture on `StudioCanvas.vue` reaches `useStudioInput.ts` and then `useStudioDrag.ts`, `useStudioEditing.ts` or `useStudioTools.ts`.
3. `useStudioDraft.ts` applies it as an edit operation (`src/studio/editOperations.ts`), which rewrites the source; several selected items take a batch (`applyEdits`), checked and undone as one edit.
4. `compileEditDocument` (`src/studio/editValidation.ts`) compiles the source to bytes and decoded planes.
5. `checkStudioEdit` (`studioLocks.ts`) checks the decoded pixels against the lens's locks (`validateEdit` in `editValidation.ts`, with the lens locks from `lensRules.ts`). What an accepted edit changes in other items' output, such as a fill that pours differently around a moved outline, is reported as a side effect (`src/studio/sideEffects.ts`), not refused; AI proposals report theirs the same way.
6. A completed gesture emits its edited document to `studio/workspace/CreateWorkspace.vue` and saves a per-part draft through `projectPartDrafts.ts`. The editor previews the draft while MAIN keeps the last update. Update submits all changed parts together through `project/projectSession.ts`, which validates the complete candidate, admits it at a safe boundary, records one History step and saves it conditionally.

**An image becomes project art**

`src/creative/imageOperations.ts` supplies the same pure proposals for editors
and tools: `traceImageChanges` attaches immutable originals and normalized
pixels, and `makeCelsChanges` appends prepared native VIEW cels. Submit the whole
proposal through `ProjectSession` to share autosave, Undo, Redo and History.
PICTURE tracing blends above art by default; its optional `behindArt` field and
opacity persist with the reference. The editor keeps its normal canvas layout.
Attachments use SHA-256 document keys and History's blob store. Private archive
version 1 writes each image blob once in `ATTACHMENTS/`, shared by the workspace
and History; public exports contain playable resources. Workspace and History
version 1 include image documents, game notes and chat checkpoints.
The image panel and generation controller load at their first use. Generate
submits the chosen prompt, model, quality and size directly. Agent and image
requests share a budget with actual reported spend and Stop; a completed request
that crosses the budget pauses the task with Continue and Discard. Hero preview changes presentation
pixels; interpreter state and recorded play retain the admitted game.
`src/creative/imageOperations.ts` detects alpha or corner-colour backgrounds,
boxes connected figures across sheet gaps and derives cel width from one height.
`src/creative/imageCelGeometry.ts` owns pixel snapping, bounded drawing,
linked edge resizing, unlinking, ordering and loop assignment. The sheet editor
asks before replacing edited boxes and renders thumbnails from prepared cels.
The marks stay local until Add cels stages the VIEW. Update submits the proposal. Editing a mirror loop gives it independent cels while
preserving its displayed frames.

**A LOGIC edit becomes a saved project**

**Edit** on a game's card, or **Edit in Create** in its ⋯ menu, opens the running workspace.
`studio/workspace/LogicEditor.vue` retains Monaco models and their view state,
with code intelligence from the analysis worker. `projectPartDrafts.ts` saves only
the edited part after a short pause and journals pending writes for recovery. Each
stored edit records the part it was typed over, so an edit whose part the game
left alone stays ordinary, and a part both changed is combined or waits for the
creator's choice. `mergePart` (`projectPartMerge.ts`) is the only way in which two changes to one
part meet, for an unsaved edit, for a finished room and for the Agent's change: it alone knows which parts merge by line, by
entry or not at all, and its callers decide what to do with the answer. The Agent's tests merge by
the same names in `src/authoring/projectTestsMerge.ts`.
Invalid source remains a draft while the admitted game runs. Update sends the changed parts together through `ProjectSession`
admission and adds one History step. The worker compares two hidden arrivals in the running room
(`app/src/worker/roomArrival.ts`), one on the new files and one that takes them after its first cycle.
When both show, sound and set the same, the running game takes the files at its next message or
completed cycle; otherwise the room starts again. When it cannot tell within half a second, or the
start stops with an error, only a change to a LOGIC, PICTURE or VIEW that the room uses starts it
again. A room that LOGIC 0 runs without a LOGIC of its own has no start, so the game takes the files
where it stands. Undo, Redo, Restore and an Agent change choose the same way. Any change that goes into a game
that stopped on an error starts its room again. Every editor shares the same update and history owner.

**Where authority lives.** Each of these is a check in code:

- `agent/AgentPanel.vue` renders the conversation in both Play and Create.
  `agent/workspaceAgent.ts` owns its chats, requests, results and recovery.
  Each request captures its mode, authority, profile, runtime and resource identity;
  Play inspects, while Create answers questions or proposes requested edits.
  Prepared inspection actions apply read-only authority to their own request.
  Installed editions use the same controller over detached documents with a
  conversation-only storage adapter. Opening an editable copy carries its chats.
- `WORKSPACE_AGENT_TOOLS` in `app/src/agent/workspaceAgentTools.ts` combines project changes, Notes and image tools for Create. Tool help comes from `VOCABULARY_ACTIONS` through `toolDescription`.
- `AUTHORING_TOOL_NAMES`, `ASK_TOOLS` and `SELECTION_TASK_TOOLS` in `src/agent/tools.ts` are allowlists for room authoring, inspection and offline selection checks: a tool outside the selected list is refused before dispatch. Create edit requests dispatch only `WORKSPACE_AGENT_TOOLS`.
- `prepareRoomPatch` accepts a room only if it is whole: it parses every payload under the game's profile, lets the vocabulary only grow, and stages the result on a copy.
- `editValidation.ts` checks Studio gestures by their decoded pixels. Workspace agent changes use `src/authoring/projectAgentCandidate.ts` to validate complete coordinated documents and native resources; `src/studio/agentScope.ts` holds a proposal for a selection to that selection.
- `src/agent/projectInspection.ts` reads a detached native image for agent inspection, with resource-local failures and no candidate or admission capability. Exact document reads carry draft identity; native reads retain resource evidence origins and add the selected profile and resource revision. Admitted metadata accompanies live bytes only when their resource identities match. Agent inspection withholds authored world intent, retains pending reviews on interruption, and saves conversations through the ordinary ownership and storage checks.
- `project/projectTransaction.ts` owns saved, installed and current: the base an edit was made from, what storage holds, and what the running game confirmed it installed. Without an open `ProjectSession` it refuses an AI turn and a write (a room built during Play, a chat) as stale unless storage still holds its base; a session's commits and an autosave check theirs as they are written (`gameStorage.ts`). Only an acknowledged install moves the booted game forward.
- `project/projectSession.ts` owns Create’s current documents, diagnostics, live admission, autosave and History. Workspace editors store per-part drafts. Update submits their complete change set; approved agent changes submit through the same admission pipeline. Apply takes a validated coordinated change set; while **Apply changes automatically** is on (`settings/autoApply.ts`, a browser setting that starts on), each valid proposal is recorded immediately. It waits for Apply when it edits a stored test, changes a part whose unsaved edit clashes or still waits for a choice, changes a place that the creator changed too since the task began, fails a test only beside the creator's changes, or has an uncertain result: a follow-up that failed or had a failing step, a continued task whose parts had changed, or anything after a change that waits; a step that failed and was corrected in the first request holds nothing. The Agent's change goes in beside what the creator changed meanwhile, by the same rules as a finished room (`agentStepOnto` in `agent/projectTurn.ts`). A review that waits keeps its original base and follows the project (`followGame`), so it shows what Apply does, and it ends when nothing is left to change. For each part in its `both` the creator picks a version: a pick belongs to its review and to the two versions that it was made between, and a new message or Continue in that chat waits for it (`requirePick`). `problem` says why a change cannot go in. After a change that met the creator's own, its tool result names the parts and moved numbers for the Agent to read again. Chat checkpoints identify the change and its preceding History commit.
- The logic assembler and the container writer are the validators of last resort.

Two words carry more than one meaning. `prepareRoom` is the engine's host hook,
`AgentSession.prepareRoom` is the turn that answers it, and `prepareRoomPatch`
is the check on that answer. The known-games catalog (`src/games/knownGames.ts`)
fingerprints releases, while the Home shelf (`app/src/library/gameCatalog.ts` and a
host's `catalog.json`) lists games to play.

**Project storage and archives.** Follow the
[release contract](../AGENTS.md#release-contract) when extending formats or versions.
Stored bodies, the localStorage index and
private `PROJECT.JSON` archives retain released version 1. Agent fields keep
their original top-level layout and are optional for manually authored games.
Optional `workspace`, `projectHistory`, `chats` and `recoveryDraft` fields carry
source documents, edit History, task conversations and unfinished detached draft
state. Workspace and project History are version 1. Missing optional fields read
as their original absence; unknown versions refuse without rewriting data.
Chats contain transcripts and messages, with model handoffs summarized into a
continuing conversation. Public game exports contain playable resources.
Optional message fields retain captured request authority, task identity, spend
and typed results. Resource inspection results retain their exact source or native
payload under the selected profile; applied changes reconstruct their previews
from History. Navigation checks project and document identity before opening an
editor. Later resources are opened explicitly from earlier result previews.
Private backups preserve the stored playable files byte for byte; public Game
exports still synthesize an empty `OBJECT` when a game lacks one.

These are separate contracts; a version on one says nothing about another.
Every writer version and accepted reader set is a constant in the cited code:

| Contract                                                                                                                                           | Writer | Reads          | Migration trigger                                                                                                                                                                                                                                                           | Retained fixture                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Playback recording (`recording.version`, `src/agent/history.ts`)                                                                                   | 3      | 1–3            | Version 3 adds the parked window's pixel frame (`saved.window`), the `menu`/`joystick` causes and `pcDisplay` on boots and anchors. An Update may carry `patch` (1.3.6), what it changed; without it the event holds the whole project                                      | `app/test/formats/project-v1.zip` (v1), `test/formats/history-v2-project-image.json` (v2)      |
| Host autosave image (`src/runtime/persistence.ts`)                                                                                                 | 2      | 1–2            | Version 2 admits the parked window's pixel frame (`saved.window`) in the continuation                                                                                                                                                                                       | `app/test/formats/history-1.2.2-paused-reenter.json` (released anchors inside the worker tape) |
| Engine replay state inside tapes, History checkpoints and recorded tests (`src/runtime/replayState.ts`)                                            | 2      | 1–2            | Written only while a state carries corrected 2.001 booter playback; every other state keeps the released form, so its fingerprint is unchanged. Omission means version 1; the recording restore boundary migrates released booter sound cursors from their resource's bytes | `test/formats/sound-1.2.4.json.gz`                                                             |
| Stored project body (`monotio.agi.stored-project`) and localStorage index (`monotio.agi.project-index`), `app/src/project/gameStorage.ts`          | 1      | 1              | None — extend at the same version with optional fields                                                                                                                                                                                                                      | `app/test/formats/project-v1.json`, `project-v1.zip`                                           |
| Private archive `PROJECT.JSON` (`monotio.agi.project`) and `HISTORY.JSON` (`monotio.agi.history`) wrappers                                         | 1      | 1              | None — the nested History recording carries its own version                                                                                                                                                                                                                 | `app/test/formats/project-v1.zip`                                                              |
| Workspace (`monotio.agi.project-workspace`), edit History (`monotio.agi.project-history`) and recovery draft (`monotio.agi.recovery-draft`) codecs | 1      | 1              | None                                                                                                                                                                                                                                                                        | `test/formats/project-workspace-v1.json`, `project-history-v1.json`, `recovery-draft-v1.json`  |
| Game tests `TESTS.JSON` (`monotio.agi.tests`)                                                                                                      | v2     | v1–v2          | v2 adds deterministic entropy: a v1 document reads with `rngVersion: 1` and keeps it on edit; new tests default to version 2                                                                                                                                                | `TESTS.JSON` in `app/test/formats/project-v1.zip` (v1)                                         |
| Walkthrough tape (`monotio.agi.walkthrough`)                                                                                                       | v2     | v1–v2          | v2 selects RNG version 2                                                                                                                                                                                                                                                    | `app/public/walkthroughs/*.json` (all v2; no v1 tape is retained)                              |
| IndexedDB `monotio-agi-projects` schema (`app/src/project/gameBodyStorage.ts`)                                                                     | 2      | upgrade from 1 | Schema 2 fences older application writers from the coordinated project/History transactions; a schema-1 database's records are preserved                                                                                                                                    | —                                                                                              |

Authentic save files retain their existing contract. The workspace codec stores
text and bytes exactly without compiling them; recompile documents against their
resource revision to establish that sources reproduce playable bytes, as
`app/src/project/localProject.ts` does at creation.

Readers keep the original stored replay state and fingerprints. History viewing and
rewind ([historyDrive.ts](../app/src/worker/historyDrive.ts)) and retained earlier sessions
([resumePoint.ts](../app/src/worker/resumePoint.ts)) share `fingerprintMatchesRecorded` in
[releasedHostImage.ts](../app/src/worker/releasedHostImage.ts): it authenticates the stored
fingerprint before deriving a migrated expectation. An old booter-sound tape can differ
after its anchor because of the earlier sound-timing correction; see
[2.001 speaker row execution](fidelity.md#2001-speaker-row-execution).

### Terminology

The glossary in `src/vocabulary.ts` gives each concept one term per register.
Plain words belong in visible copy, Help and lessons.
Technical words belong in engine explanations, LOGIC documentation and tool contracts.
Code names use the technical term in camelCase; `Studio` names the canvas editor implementation.
Editor features have vendor-neutral names: code intelligence, completion, signature help,
hover documentation.

| Concept              | Plain                                        | Technical                    | Code                                      |
| -------------------- | -------------------------------------------- | ---------------------------- | ----------------------------------------- |
| LOGIC                | LOGIC                                        | LOGIC N                      | logic                                     |
| shared LOGIC         | SHARED LOGIC                                 | shared LOGIC                 | sharedLogic                               |
| room                 | Room                                         | room N                       | room                                      |
| PICTURE              | PICTURE                                      | PICTURE N                    | picture                                   |
| lens                 | Visual, Priority                             | visual plane, priority plane | lens                                      |
| picture item         | item                                         | item (annotated source)      | item, PictureItem                         |
| picture step         | step                                         | picture command              | step                                      |
| VIEW                 | VIEW                                         | VIEW N                       | view, ViewDocument                        |
| loop                 | loop                                         | loop N                       | loop                                      |
| cel                  | cel                                          | cel N                        | cel                                       |
| mirror loop          | mirror loop                                  | mirror bit                   | mirror                                    |
| transparent colour   | transparent colour                           | transparency index           | transparent                               |
| feet                 | feet                                         | baseline                     | feet, baseline                            |
| cel background       | Background                                   | background                   | background, CelBackground, RoomBackground |
| added to the picture | added to the picture                         | add.to.pic                   | addToPic                                  |
| SOUND                | SOUND                                        | SOUND N                      | sound                                     |
| music                | music                                        | music intent document        | music                                     |
| sound voice          | Voice, Drums                                 | channel, noise voice         | voice                                     |
| note                 | note                                         | frequency divisor            | note                                      |
| pitch                | pitch                                        | frequency divisor            | pitch                                     |
| volume               | volume                                       | attenuation                  | volume                                    |
| OBJECT               | OBJECT                                       | OBJECT file                  | objects                                   |
| inventory object     | object                                       | inventory object iN          | object, inventory                         |
| inventory            | inventory                                    | inventory, room 255          | inventory                                 |
| WORDS                | WORDS                                        | WORDS.TOK                    | words                                     |
| word meaning         | meaning                                      | word group N, synonym group  | wordGroup, group                          |
| screen object        | actor                                        | screen object oN             | ScreenObject, screenObject                |
| ego                  | hero                                         | ego, o0                      | ego                                       |
| story character      | character                                    | story character              | character                                 |
| priority             | Priority                                     | priority, band, set.pri.base | priority, priorityBand                    |
| control              | Walk: Wall, Gate, Trigger, Water             | control 0..3                 | control, walk                             |
| horizon              | horizon                                      | set.horizon                  | horizon                                   |
| base line            | base line                                    | baseline                     | baseY                                     |
| rendered frame       | frame                                        | frame                        | frame, FRAME_WIDTH                        |
| image sheet          | sheet                                        | sheet, cel region            | sheet, SheetCel, cutGrid                  |
| script buffer        | script buffer                                | script buffer, script.size   | script                                    |
| message              | message                                      | mN                           | message                                   |
| command              | command                                      | said()                       | command                                   |
| response             | response                                     | response                     | response                                  |
| flag                 | flag                                         | fN                           | flag                                      |
| variable             | variable                                     | vN                           | variable                                  |
| string               | string                                       | sN                           | string                                    |
| controller           | controller                                   | cN                           | controller                                |
| exit                 | Exit, door                                   | new.room transition          | exit, door                                |
| parts list           | parts                                        | resource, slot               | part, WorkspacePartGroup                  |
| PICTURE editor       | PICTURE editor                               | PICTURE editor               | PictureStudio, picture-studio             |
| VIEW editor          | VIEW editor                                  | VIEW editor                  | ViewStudio, view-                         |
| LOGIC editor         | LOGIC editor                                 | LOGIC editor                 | LogicEditor                               |
| SOUND editor         | SOUND editor                                 | SOUND editor                 | SoundPanel                                |
| WORDS editor         | WORDS editor                                 | WORDS editor                 | WordsEditor                               |
| OBJECT editor        | OBJECT editor                                | OBJECT editor                | TableEditor                               |
| Items panel          | Items                                        | Items panel                  | ItemList, itemGroups                      |
| Stand-in             | Stand-in                                     | probe cel                    | standIn                                   |
| Speckled brush       | Speckled                                     | splatter                     | stipple                                   |
| Onion skin           | Onion skin                                   | Onion skin                   | onion                                     |
| Trace                | Trace                                        | underlay                     | trace                                     |
| Reference image      | Reference image                              | reference image              | reference                                 |
| Focus                | Focus                                        | Focus                        | focus                                     |
| agent                | Agent                                        | agent                        | agent                                     |
| agent changes        | changes, Review, Apply, Reject               | proposal, candidate          | proposal, candidate                       |
| project history      | History, version, Name this version, Restore | commit                       | history, commit                           |
| engine checkpoint    | Earlier                                      | checkpoint                   | checkpoint                                |
| resource commit      | Saved                                        | commit                       | commit                                    |
| plan                 | plan                                         | plan                         | plan                                      |
| game tests           | game tests                                   | game tests                   | gameTests                                 |
| Test walk            | Test walk                                    | Test walk                    | walk                                      |
| Playtest room        | Playtest room                                | Playtest room                | playtest                                  |
| launch               | launch                                       | launch                       | launch                                    |

Game content and `FORMAT_LITERALS` are outside the glossary.

### Extending

See [extension recipes](extending.md) for adding profiles and workspace agent
tools, [game briefs](../games/README.md#adding-a-template) for templates, and
[stored eval cases](../evals/README.md#offline-verification) for regression inputs.

| Task                                 | Files                                                                                                                                                                                                                                                                                                                                                | Test                                                                                                                    | Gate                                   |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| An agent tool                        | Its definition in the family's module (`src/agent/roomTools.ts`, `pictureTools.ts`, `authoringToolDefinitions.ts`, …), gathered into `AGENT_TOOLS` in `src/agent/tools.ts`; add it to `ASK_TOOLS` or `SELECTION_TASK_TOOLS` only if those sessions need it; Create tools belong in `WORKSPACE_AGENT_TOOLS` in `app/src/agent/workspaceAgentTools.ts` | `test/agent-tools.test.ts` or the family's test; a failure it must reject as a JSON case in `evals/fixtures/bad-cases/` | `npm run eval:replay`, `npm run check` |
| An interpreter quirk for one profile | A flag on the profile in `src/runtime/profile.ts`, its behavior in `src/runtime/`, and an entry in `docs/fidelity.md` with build, binary hash, addresses and conclusion                                                                                                                                                                              | A hand-computed engine test under `test/`; the code comment cites the entry, checked by `test/doc-citations.test.ts`    | `npm test`, `npm run check`            |
| A fan game the app recognises        | A `KNOWN_GAMES` entry in `src/games/knownGames.ts`: the SHA-256 of its `WORDS.TOK` and `OBJECT`, its era and profile                                                                                                                                                                                                                                 | `app/test/known-games.test.ts`; `npm run fixtures:audit` on your copy in `games/`, where fixture tests skip without it  | `npm run check`                        |
| A PICTURE editor tool                | `StudioTool` and `TOOL_SHORTCUTS` in `app/src/studio/studioTools.ts`, a rail entry in `StudioToolRail.vue`, its name, status-bar hint and cheat-sheet line in `studioHelp.ts`, handling in `useStudioTools.ts`                                                                                                                                       | `app/test/studio-tools.test.ts`; `app/e2e/studio-tools.spec.ts` for the visible path                                    | `npm run check`, the spec              |

TypeScript holds the editor recipe together: a tool without a shortcut or help
text does not compile, the rail reads its shortcut from `TOOL_SHORTCUTS`, and
`studio-tools.test.ts` fails when two tools share a letter. A new edit
operation goes in `src/studio/editOperations.ts` with a test in
`test/studio-edit-operations.test.ts`; the editor validators check it like any
other edit.

## Loading by activity

`npm run check` catches static imports of deferred Home modules in `lint:deps`,
using the existing dependency graph. It follows imports and re-exports from the
Home entry and earlier-progress activity; dynamic and type-only edges end a path.
The source patterns and activity roots live in `scripts/deferred-modules.mjs`,
shared with the bundle check. Failures show the import path; the step reports its
elapsed time. `npm run check:bundle` remains the authority for emitted chunks
after a production build.

`npm run check:bundle` runs after `npm run build` and fails, in CI too, when the
compressed JavaScript, CSS, fonts or workers loaded from opening Home to a catalog
game's first frame outgrow their budgets. It measures Home, cold Play and the
Create shell separately and checks their module paths: the agent, debugger,
editors, WORDS analysis and SOUND previews load with their activities. Home
uses cached opening images; clicking Play loads and checks the catalog game.
Editor families load on first use. The agent loads when its panel opens or an
editor requests suggestions.
`app/e2e/lazy-authoring.spec.ts` walks the same path in a browser, on the
development server and on the production build. It checks which source modules
each requested script carries. Separately,
`app/e2e/perf-budgets.spec.ts` bounds cold-boot preparation work and checks
editor outcomes. Draft edits bound whole-game builds per key or stroke, and map
tests require warm opens to reuse prepared pictures. Elapsed boot, frame and
input samples are retained as `performance-*.json` trends. There is currently no
same-job main baseline, so those timings do not decide regressions or emit
regression warnings. The `@perf` tests run alone on one worker through
`npm --prefix app run e2e:perf`; the ordinary browser command leaves them out,
and CI gives them a separate Linux job. Change a work bound only on purpose and
give the reason in the commit.

## Design system

The app styles itself from `app/src/styles/tokens.css`: colours, font sizes,
spacing and radii are tokens, and the base controls (buttons, dialogs, chips,
icon buttons) live in `app/src/ui/`. `npm run lint:tokens` fails on raw colours,
font sizes and radii outside the tokens file, so new chrome should reach for a
token or a `ui/` component first.
`app/ui-gallery.html` and `app/studio-harness.html?probe=1`
are dev/test pages. Run `npm run dev`, then open their corresponding URLs.

### UI fonts

UI text uses the self-hosted variable Geist 1.7.2 subset named AGI Geist;
code, coordinates and keyboard chips use Geist Mono 1.7.2. Both cover Latin
text and the UI's punctuation, arrows and keyboard symbols. AGI Geist includes
static outlines for missing symbols from Inter 4.1, Noto Sans Math and Noto Sans
Symbols 2. Mono uses AGI Geist for missing symbols. All these font sources and
derivatives use SIL OFL 1.1; [NOTICE](../app/public/fonts/NOTICE.txt) and the complete
licences under `app/public/licenses/` ship with them. The game's GPU text uses
the project's separate 8×8 bitmap font.

The two WOFF2 files in `app/public/fonts/` are 29,228 and 22,404 bytes. Both are
used on Home, so `app/index.html` preloads them with `crossorigin`; CSS uses
`font-display: swap`. The tokens provide Arial/Liberation Sans and Courier
New/Liberation Mono fallbacks with `size-adjust` and vertical metric overrides.
The adjustments match average advances of ASCII letters and digits at weight
400 and Geist's 1005/-295/0 ascent/descent/gap per 1000 units. This reduces
loading shifts; individual strings and other weights can still differ before
the fonts load. Loaded Latin text uses the same metrics across platforms;
glyphs outside the subset may use installed fonts. Monaco reads `--font-mono`
when each editor is created and remeasures after fonts finish loading.

The bundle check counts both fonts separately with a 55 kB compressed budget;
WOFF2 is already compressed. Font changes also need `e2e/ui-font.spec.ts`, the
Studio layout specs and `npm --prefix app run e2e:perf`. The font spec checks
Chromium's actual glyph sources, including symbols and Monaco, and verifies
that the page requests two WOFF2 files.

To reproduce the subsets, install `fonttools[woff]==4.66.1` in a Python virtual
environment. Supply these upstream TTFs in one source directory:

| Files                                    | Upstream source                                                                                                                                                |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Geist[wght].ttf`, `GeistMono[wght].ttf` | [Geist 1.7.2 release](https://github.com/vercel/geist-font/releases/tag/v1.7.2)                                                                                |
| `InterVariable.ttf`                      | [Inter 4.1 release](https://github.com/rsms/inter/releases/tag/v4.1)                                                                                           |
| `NotoSansMath-Regular.ttf`               | [Google Fonts math source](https://github.com/google/fonts/blob/dbd1ab6e65dc59bcda3ca8de9fd372f58f98e0af/ofl/notosansmath/NotoSansMath-Regular.ttf)            |
| `NotoSansSymbols2-Regular.ttf`           | [Google Fonts symbols source](https://github.com/google/fonts/blob/7b6724ac7ececc713e9ba93af309f7520c9a80a3/ofl/notosanssymbols2/NotoSansSymbols2-Regular.ttf) |

Run `python scripts/subset-ui-fonts.py <source-directory> <output-directory>`.
The script verifies source SHA-256 identities, retains the 100–900 weight axes
and licence metadata, adds missing symbol outlines at their default weight,
and preserves timestamps for repeatable bytes. Review the generated files
before replacing the bundled ones; update their content-hashed URLs in the
tokens and preload links together. Keep the upstream OFL notices with them.

## Interpreter behavior

The engine implements Peter Kelly's
[AGI behavioral specification](https://peterkelly.github.io/agi-re/spec/).
Before implementing an opcode, read the common contract and the variants for the
selected interpreter profile.

When a game depends on behavior the specification leaves open, or builds
disagree, the original interpreter is the reference.
[Interpreter compatibility](fidelity.md) collects what is known and how it
was established; its [coverage table](fidelity.md#coverage) summarizes each
aspect's evidence per platform, and its appendices describe the tooling for inventorying, decoding,
disassembling and probing an interpreter you supply locally. Record a new
finding there with its build, binary hash, addresses and conclusion, label facts
and inferences, and cite the entry's heading from code comments; the offsets
stay in the entry. Documented hardware limits are allowed. MAME also emulates the
graphics and sound chips, so explain each difference instead of copying MAME's
output. Keep decoded binaries and disassembly with your local
fixtures, outside the repository.

## Known limits

Findings that were looked at and declined, so that nobody has to find them again. An entry says what
happens, who meets it, why it stays and where the code is. Differences from the original
interpreters belong in [Interpreter compatibility](fidelity.md) instead.

- **Lint finds a forgotten `await` only in the browser specs.** Contributors meet it: a dropped
  promise in `app/src/` passes the checks. The rule marked 31 calls there, such as `nextTick` and
  `resumeAudio`, whose result nobody waits for, and reading types for every file makes linting much
  slower. `eslint.config.js`, `monotio_agi/browser-specs`.
- **Undo of a part that an imported game was missing stops Update.** The creator of a game whose
  LOGIC names a part it never had adds that part, updates and presses Undo. The project goes back,
  but the game keeps its last working build, and Update asks for the part until Redo, a new part or
  a change to that line. History does not record whether a version ran, so the app cannot tell this
  one from a version with a mistake. `src/authoring/projectEdit.ts`, `readExistingDamage`.
- **A form can take a flag or variable that an imported game reaches by number.** Nobody is known to
  have met it. Most original games set some flags by a number in a variable, so none is provably
  free, and the Add forms take the highest that no LOGIC names, as does a finished AI room whose flag
  has to move. One Undo takes it back. The Agent's tools refuse instead.
  `src/authoring/resourceAllocation.ts`, `freeStateId`.
- **A deleted room and a new LOGIC in one Update count as a new number.** A creator can meet it:
  the hero, and what lies in the deleted room, move to the new LOGIC in the running game. The bytes
  alone cannot tell the two apart, and Undo and the timeline hold nothing more. The project and its
  starting places stay as written, and **Restart** begins afresh. `src/runtime/previewAdmission.ts`,
  `renumberedRooms`.
- **A line that a form adds also runs when the room jumps to its last label.** A creator meets it in
  a room that ends in `done: return;`: a new answer works even where the room skips its own. Before
  the label, a new door or thing would not work in a room that jumps there when nothing is typed. One
  Undo takes it back. `src/authoring/guidedSource.ts`, `insertBeforeFinalReturn`.
- **A step that failed and was then corrected holds no Agent change.** A creator can meet it: the
  Agent's first try at one part fails, a later one works, and the change goes in by itself. Asking
  each time would stop most tasks, and Undo beside the message takes the whole change back.
  `app/src/agent/workspaceAgent.ts`, `hadFollowupFailure`.
- **The Agent can still write over a line of yours after it was told to read again.** A creator can
  meet it: both changed one LOGIC and the two versions were joined, or a stopped task went on after
  an Update. The Agent then writes that LOGIC whole from memory, or in the same answer, before it
  reads the note. Undo beside the message and History bring the line back. Refusing such a write
  needs a list of what each tool replaces and costs a paid round each time.
  `app/src/agent/workspaceAgent.ts`, `creatorChangesHint` and `READ_AGAIN`.
- **A change of the Agent can go in without a run of the tests.** A creator can meet it while changes
  apply by themselves: a step that the Agent makes with `propose_changes` goes in at once, and the
  tests run only when the Agent asks for them or finishes with work still in hand. Undo beside the
  message takes the step back. Running every test after every step would slow each task.
  `app/src/agent/workspaceAgent.ts`, `offer`.
- **A stopped task offers a line again that the creator had declined.** A creator can meet it: they
  press Stop, pick **My version**, then **Continue**. The stopped task still holds its own line and
  offers it once more. It never goes in by itself: the change waits for Apply, and **Reject** ends
  it. `app/src/agent/unfinishedTask.ts`, `restageChanges`.
- **After a reload the dot on the Agent button waits until the Agent has been opened.** A creator
  meets it when they reload while a change waits. The chats load with the Agent, which keeps them
  out of the start of every game, and the change waits there unharmed.
  `app/src/agent/AgentPanel.vue`, `changeWaits`.
- **A line on the World map can be hard to follow between rooms that were moved close together.** A
  creator can meet it by dragging: with rooms close on both sides of a line, part of it runs under
  one of them, and between two rooms that nearly touch, the arrowhead turns round or the line goes
  away. The room's card lists every exit, and moving a room a little brings the line back.
  `app/src/world/graphGeometry.ts`, `pairLines`.
- **An automatic change can wait for Apply after an unrelated edit.** A creator can meet it when
  their own edit to another part lands in the instant that the Agent's change goes in. Nothing is
  lost: **Apply** puts it in. `app/src/agent/workspaceAgent.ts`, `offer`.
- **New words from both sides can leave a choice where neither version goes in.** A creator can meet
  it: they add a command while the Agent adds another, or an AI room and a chat task each add one.
  The Words list is one part, and each LOGIC needs its own new word, so Apply says that the change
  does not build. Nothing is lost: **Reject**,
  then ask again, and the Agent starts from the game as it is. Joining the lists needs new word
  numbers. `app/src/project/projectPartDraftRule.ts`, `partHasEditor`.
- **The Agent's version that the creator picks can call a LOGIC that they deleted.** Nobody is known
  to have met it: both changed one line, and the Agent's line calls that LOGIC. Apply puts it in,
  says that the change left errors, and shows Undo beside it. Without a choice open the change waits
  and says why. `app/src/agent/projectTurn.ts`, `agentStepOnto`.
- **An Agent change can use a flag that only an unsaved edit uses.** A creator can meet it: they type
  `reset(f60)` and have not pressed Update when the Agent's change starts to use flag 60. Only
  updated parts count, or every key would check the review again. Changing either number mends it.
  `app/src/agent/projectTurn.ts`, `agentStepOnto`.
- **The copy of a remix in a local `games/` folder names the remix's parent as its own.** Nobody is
  known to have met it: only a development server has such a folder, a recorded test makes the copy,
  and it is downloaded before it opens again. Only the line about its origin is wrong.
  `app/src/library/useGameLibrary.ts`, `onExportAgiZip`.
- **Picking My version does not settle a flag that both took by number.** Nobody is known to have met
  it: the creator and the Agent change one line of a LOGIC, and both start to use the same free flag
  or variable there by its number instead of a name. Apply stays off and says which flag it is, also
  for the Agent's other changes. Nothing is lost: change the number, or ask the Agent to use another.
  `app/src/agent/projectTurn.ts`, `agentStepOnto`.
- **My version of the World can lose a Launch for a LOGIC that the Agent deletes.** Nobody is known to
  have met it: both changed the same room text, and the same Agent change deletes a LOGIC that the
  creator gave a Launch meanwhile. The review names the deleted LOGIC and not the Launch that goes
  with it. One Undo brings both back. `src/authoring/projectEdit.ts`, `prepareProjectEdit`.
- **A new image provider counts from the next picture, also in the middle of a task.** A creator who
  changes it in AI settings meets it. Often the old one just refused, and waiting for the next task
  would keep the pictures failing. `app/src/agent/agentImageGenerator.ts`.
- **A LOGIC that replays a sound for ever is not named.** A creator meets it: the game stands still
  without a note, and in Play the Create button asks to continue the game first. An Update to that
  LOGIC mends it. Naming it would also name healthy waits for a sound. No known game does this.
  `app/src/worker/cycle.ts`, `reportRepeatingLogic`; `app/src/worker/resumePoint.ts`, `gameStuck`.
- **A slow computer can name a LOGIC that waits for many very short sounds.** Nobody is known to
  meet it: the page has to ask the game for its state eight times a second or less, where sixty is
  normal, and one pass has to wait for dozens of separate sounds. The note changes nothing in the
  game and goes away when the pass ends. The same two places.
- **An Agent change can wait on Home when browser storage is full.** Nobody is known to have met it:
  the change lands while another game is loading, and the browser refuses both the save and the
  recovery copy. The start stops and says that it could not save. The change stays in the page, and
  the next start saves it once there is room; a reload loses it.
  `app/src/engine/useGameLifecycle.ts`, `takeOver`.
- **Starting the open game again while the Agent changes it asks for a reload.** A creator can meet
  it with **Start over** in the moment a room is finished. The change is saved, but the game started
  just before it, so Create says that the game changed in another tab, and **Reload** brings the
  change. The same place.
- **Undo start over refuses after the Agent, Undo or Restore broke how a room starts.** A creator can
  meet it. The timeline then ends inside the room entry that stopped the game, and a moment before it
  can still be resumed. An Update from the button ends before the entry. Running the other entries at
  once would change when their first pass is recorded. `app/src/worker/projectAdmission.ts`.
- **A finished AI room can wait for a flag that it could have moved.** A creator can meet it: they
  add a Launch that sets a flag while the room is built, and the room took the same flag. The card
  says so; undoing the Launch and **Retry** lets the room in. In an imported game whose tests were
  never edited, a moved flag can also meet the number that such a test checks.
  `app/src/agent/projectTurn.ts`, `apartFromCreator`.
- **The tutorial says "Depth" where the PICTURE editor says Priority.** A player who repairs the third
  exhibit reads it. New text makes a new release of the tutorial, which would stand on Home as a second
  game beside the one that a player has. Correct it with the next change to its resources.
  `games/adventure-department/game.ts`, `STUDIO_LINE`.
- **An edited message can delay saving your place in a Project file.** A creator who updates a
  message while it stays open in Play gets the last saved position that still loads, or none.
  Return to **Play**, close the message and download again. `app/src/worker/dispatch.ts`,
  `projectCheckpoint`.
- **A timeline can refuse a moment made after a playing sound got shorter.** A creator can meet it: they
  shorten a SOUND with an Update while the game plays it. The game plays the old notes to their end, and
  a pause in that time cannot be resumed from the timeline. Other moments can. `src/runtime/engine.ts`,
  `captureReplayState`.
- **From my game runs the open room once before it returns.** Nobody is known to have met it: a room
  that quits the game as it starts, updated together with **From my game**, ends the game on Home. The
  project is saved. `app/src/worker/roomLaunch.ts`, `prepareRoomLaunch`.
- **A game that stops right after a restart under an open message keeps no moment of it.** Nobody is
  known to have met it: a message is open, **Update and restart** is chosen, and the room fails on a
  part it picks by chance. Create names the mistake, and an Update goes on from there.
  `app/src/worker/history.ts`, `historyStop`.
- **Back to a room can lead to a new room that took an old number.** Nobody is known to have met it: a
  room gets another number, an older version is restored, and a new room takes the number that the
  first one had meanwhile. **Restart** begins afresh. `app/src/worker/resumePoint.ts`, `movedRooms`.
- **A room given number 255 takes its things to the player.** Nobody is known to have met it: 255 means
  "carried" in the list of items, so what lies in that room counts as carried, also after Undo.
  `src/authoring/projectRenumber.ts`.
- **A tab that never heard of a test saved in another tab can pay for a room that it cannot save.**
  Nobody is known to have met it: tabs of one browser hear of each other's saves, and the tab opened
  last takes the game over. The check before a paid room compares the game, not its tests, and the
  save then says that the project changed elsewhere. `app/src/authoring/useAuthoringController.ts`,
  `turnBaseGuard`.
- **A room can be paid for although it was finished elsewhere a moment before.** Nobody is known to have
  met it: the project is checked right before a paid room, and the attached pictures are read between
  that check and the request. The room then waits with **Retry** and **Discard**.
  `app/src/agent/agentSession.ts`, `referenceTurn`.
- **The World map leaves out a way back to the first room that LOGIC 0 works out.** A creator can meet
  it in an older game: LOGIC 0 runs in every room, so its exits would lead from every room to the same
  few. The way appears once the hero has walked it. `src/agent/roomMap.ts`, `everywhere`.
- **A room from the World map can go in although its way in, or its place in the plan, is gone.** Nobody is
  known to have met it: an exit is removed while AI builds the room behind it, or an older version is
  restored in the moment the finished room goes in. The map shows what the room's LOGIC does, and one
  Undo takes the room out. `app/src/authoring/useAuthoringController.ts`, `buildRoomFromMap`.
- **A new room can take a number that LOGIC leads to.** A creator can meet it in a large game: they add a
  room before the World map has read every LOGIC, so the exit leads to the new room.
  `app/src/world/useRoomMap.ts`, `addPlannedRoom`.
- **Leaving asks about a Playing note that was erased again.** Nobody is known to have met it: the
  browser has no space left, and a note is typed and erased. **Discard and exit** leaves the game.
  `app/src/world/useRoomMap.ts`, `persistNote`.
- **An edit of two parts made while Undo runs can lose one of them.** Nobody is known to have met it,
  and a hand is hardly quick enough: after **Discard changes** and an Agent change, a door is moved in
  the picture before **Undo this** has ended. Its LOGIC waits for a choice, and the next Undo puts the
  discarded picture over the new one. `app/src/project/projectPartDrafts.ts`, `rebase`.
- **A picked colour can also reach a part of the picture beside the one that was clicked.** A creator can
  meet it where a later line cuts a filled area in two: a picture holds one colour for each drawing
  command, so both halves take it. One Undo takes it back. `src/studio/pictureQuery.ts`, `patchLines`.
- **Undo can put the cursor at the other of two equal lines.** A creator can meet it after deleting one of
  them: the text alone does not tell which one went. The text itself is right.
  `app/src/project/projectTextMerge.ts`, `changeEnd`.
- **A half-typed name of a Launch is stored when the page goes to the back.** A creator can meet it on a
  phone. The page may never come back, so its field stores what it holds, and the cursor stays for
  the rest of the name. `app/src/App.vue`, `commitTypedText`.
