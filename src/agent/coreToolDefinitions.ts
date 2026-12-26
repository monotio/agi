import { toolDescription, parameterDescriptions } from "../vocabulary.ts";
/** Schemas for core resource editing and runtime inspection tools. */
import type { ToolDefinition } from "./tools.ts";
import { MAX_FRAMES } from "./frames.ts";
import { VIEW_SOURCE_DOC } from "../view/viewSource.ts";

/** A variable check: exact `value`, or an inclusive `min`/`max` range. */
const VAR_ASSERTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "integer", minimum: 0, maximum: 255 },
    value: { type: ["integer", "null"], minimum: 0, maximum: 255 },
    min: { type: ["integer", "null"], minimum: 0, maximum: 255 },
    max: { type: ["integer", "null"], minimum: 0, maximum: 255 },
  },
  required: ["id", "value", "min", "max"],
};

/** Step vocabulary shared by playtest_room and stored game tests (write_game_tests). */
export const PLAYTEST_STEPS_SCHEMA = {
  type: ["array", "null"],
  maxItems: 256,
  items: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: [
          "command",
          "move",
          "enter",
          "wait",
          "key",
          "direction",
          "walkTo",
          "answer",
          "walkWaypoints",
          "walkPath",
        ],
      },
      command: { type: ["string", "null"], maxLength: 80 },
      direction: {
        type: ["string", "integer", "null"],
        enum: [
          "up",
          "up-right",
          "right",
          "down-right",
          "down",
          "down-left",
          "left",
          "up-left",
          0,
          1,
          2,
          3,
          4,
          5,
          6,
          7,
          8,
          null,
        ],
      },
      key: { type: ["integer", "null"], minimum: 0, maximum: 65535 },
      x: { type: ["integer", "null"], minimum: 0, maximum: 159 },
      y: { type: ["integer", "null"], minimum: 0, maximum: 167 },
      answer: { type: ["string", "null"], maxLength: 80 },
      until: {
        description:
          "wait, direction or move: run until this holds (room, flag or var); fails if it does not within ticks (default 600).",
        type: ["object", "null"],
        additionalProperties: false,
        properties: {
          room: { type: ["integer", "null"], minimum: 0, maximum: 255 },
          flag: {
            type: ["object", "null"],
            additionalProperties: false,
            properties: {
              id: { type: "integer", minimum: 0, maximum: 255 },
              value: { type: "boolean" },
            },
            required: ["id", "value"],
          },
          var: { ...VAR_ASSERTION_SCHEMA, type: ["object", "null"] },
        },
        required: ["room", "flag", "var"],
      },
      waypoints: {
        type: ["array", "null"],
        maxItems: 32,
        items: {
          type: "array",
          minItems: 2,
          maxItems: 2,
          items: { type: "integer", minimum: 0, maximum: 167 },
        },
      },
      target: {
        type: ["object", "null"],
        additionalProperties: false,
        properties: {
          x0: { type: "integer", minimum: 0, maximum: 159 },
          y0: { type: "integer", minimum: 0, maximum: 167 },
          x1: { type: "integer", minimum: 0, maximum: 159 },
          y1: { type: "integer", minimum: 0, maximum: 167 },
        },
        required: ["x0", "y0", "x1", "y1"],
      },
      ticks: { type: ["integer", "null"], minimum: 1, maximum: 60000 },
      captureTicks: {
        type: ["array", "null"],
        maxItems: 9,
        items: { type: "integer", minimum: 1, maximum: 60000 },
      },
    },
    required: [
      "action",
      "command",
      "direction",
      "key",
      "x",
      "y",
      "answer",
      "until",
      "waypoints",
      "target",
      "ticks",
      "captureTicks",
    ],
  },
};

/** Expectations shared by playtest_room and stored game tests. */
export const PLAYTEST_EXPECT_SCHEMA = {
  type: ["object", "null"],
  additionalProperties: false,
  properties: {
    room: { type: ["integer", "null"], minimum: 0, maximum: 255 },
    carriedItems: {
      type: ["array", "null"],
      items: { type: "integer", minimum: 0, maximum: 255 },
    },
    flags: {
      type: ["array", "null"],
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "integer", minimum: 0, maximum: 255 },
          value: { type: "boolean" },
        },
        required: ["id", "value"],
      },
    },
    vars: { type: ["array", "null"], items: VAR_ASSERTION_SCHEMA },
    printed: { type: ["string", "null"], maxLength: 200 },
    text: { type: ["string", "null"], maxLength: 200 },
    score: { type: ["integer", "null"], minimum: 0, maximum: 255 },
    object: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        num: { type: "integer", minimum: 0, maximum: 255 },
        view: { type: ["integer", "null"], minimum: 0, maximum: 255 },
        x0: { type: ["integer", "null"], minimum: 0, maximum: 159 },
        y0: { type: ["integer", "null"], minimum: 0, maximum: 167 },
        x1: { type: ["integer", "null"], minimum: 0, maximum: 159 },
        y1: { type: ["integer", "null"], minimum: 0, maximum: 167 },
        active: { type: ["boolean", "null"] },
      },
      required: ["num", "view", "x0", "y0", "x1", "y1", "active"],
    },
    reachable: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        x: { type: "integer", minimum: 0, maximum: 159 },
        y: { type: "integer", minimum: 0, maximum: 167 },
      },
      required: ["x", "y"],
    },
  },
  required: [
    "room",
    "carriedItems",
    "flags",
    "vars",
    "printed",
    "text",
    "score",
    "object",
    "reachable",
  ],
};
export const CORE_AGENT_TOOLS: readonly ToolDefinition[] = [
  {
    name: "read_diagnostic",
    description: toolDescription(
      "read_diagnostic",
      "Retrieve a stored diagnostic artifact by `id` (a tool result's diagnosticId when fields were truncated). `fields` limits output to named detail fields; `offset`/`limit` page the serialized text.",
    ),
    parameters: parameterDescriptions("read_diagnostic", {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, maxLength: 32 },
        fields: {
          type: ["array", "null"],
          maxItems: 16,
          items: { type: "string", minLength: 1, maxLength: 64 },
        },
        offset: { type: ["integer", "null"], minimum: 0 },
        limit: { type: ["integer", "null"], minimum: 1, maximum: 131072 },
      },
      required: ["id", "fields", "offset", "limit"],
    }),
  },
  {
    name: "read_room",
    description: toolDescription(
      "read_room",
      "Inspect a room's compiled resources, intent, dependencies, bindings, inventory, live state and screen objects. Null `room` selects the live room. `state` requests the full interpreter tables. `compact` omits zeroes, `variables`/`flags` select indices; null returns the live summary only. `frames` returns the last `count` (1..9) frames oldest first, sampled every `stride` cycles. `sheet` (default true) tiles them into one contact sheet, `plane` is visual or priority. Live state is paused; resources include staged edits. Missing live deps report per-section errors.",
    ),
    parameters: parameterDescriptions("read_room", {
      type: "object",
      additionalProperties: false,
      properties: {
        room: {
          type: ["integer", "null"],
          minimum: 0,
          maximum: 255,
        },
        state: {
          type: ["object", "null"],
          additionalProperties: false,
          properties: {
            variables: {
              type: ["array", "null"],
              maxItems: 256,
              items: { type: "integer", minimum: 0, maximum: 255 },
            },
            flags: {
              type: ["array", "null"],
              maxItems: 256,
              items: { type: "integer", minimum: 0, maximum: 255 },
            },
            compact: { type: ["boolean", "null"] },
          },
          required: ["variables", "flags", "compact"],
        },
        frames: {
          type: ["object", "null"],
          additionalProperties: false,
          properties: {
            count: { type: ["integer", "null"], minimum: 1, maximum: MAX_FRAMES },
            stride: { type: ["integer", "null"], minimum: 1, maximum: 255 },
            sheet: { type: ["boolean", "null"] },
            plane: { type: ["string", "null"] },
          },
          required: ["count", "stride", "sheet", "plane"],
        },
      },
      required: ["room", "state", "frames"],
    }),
  },
  {
    name: "write_words",
    description: toolDescription(
      "write_words",
      'Compile parser WORDS into WORDS.TOK. A word starts with a letter and uses only a-z, 0-9, apostrophes and spaces (a phrase): write break in, not break-in. Slash-separated words share an ID; `groups` preserves explicit synonyms and multiword phrases. `ignored` lists words the parser drops before matching (AGI word group 0), such as a, an and the, so LOOK AT THE NOTICE can match said("look", "notice") when at and the are ignored. A word in `ignored` cannot also appear in `groups` or `words`. Register words before using them in said(). Look and the six directions are added automatically; a direction and its letter are one word. Failure stores nothing.',
    ),
    parameters: parameterDescriptions("write_words", {
      type: "object",
      additionalProperties: false,
      properties: {
        groups: {
          type: ["array", "null"],
          maxItems: 512,
          items: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: { type: "string", minLength: 1, maxLength: 64 },
          },
        },
        words: {
          type: "array",
          items: { type: "string" },
        },
        ignored: {
          type: ["array", "null"],
          maxItems: 256,
          items: { type: "string", minLength: 1, maxLength: 64 },
        },
      },
      required: ["words", "groups", "ignored"],
    }),
  },
  {
    name: "write_logic",
    description: toolDescription(
      "write_logic",
      "Compile and replace AGI logic `room` from complete `source`, including #message directives. Use bare `return;` without parentheses. Failure returns assembler diagnostics and stores nothing; said() words must already be registered.",
    ),
    parameters: parameterDescriptions("write_logic", {
      type: "object",
      additionalProperties: false,
      properties: {
        room: {
          type: "integer",
        },
        source: {
          type: "string",
        },
      },
      required: ["room", "source"],
    }),
  },
  {
    name: "write_picture",
    description: toolDescription(
      "write_picture",
      "Compile and replace picture `room` from complete vector `source`. Returns a visual/priority/overlay comparison image, spatial metrics and revision. A `# layout: <name> x<a>-<b> y<c>-<d> colour <n>` comment reports the colour and coverage that rendered in that box with an OK/UNDERFILLED/SHIFTED/MISSING verdict. A `# actor: <name> x<X> y<baseline> width<W> height<H> priority<P>` comment reports that footprint's extent, the control values on its baseline and how many cells of higher-priority picture pixels would occlude it. Failure stores nothing.",
    ),
    parameters: parameterDescriptions("write_picture", {
      type: "object",
      additionalProperties: false,
      properties: {
        room: {
          type: "integer",
        },
        source: {
          type: "string",
        },
      },
      required: ["room", "source"],
    }),
  },
  {
    name: "read_picture",
    description: toolDescription(
      "read_picture",
      "Read editable source and rendered priority/control analysis for picture `num`. `include` selects source, image or both; `offset`/`limit` page source lines; null paging uses offset 0, a 65536-character source budget and both. Fails for absent or invalid resources.",
    ),
    parameters: parameterDescriptions("read_picture", {
      type: "object",
      additionalProperties: false,
      properties: {
        num: { type: "integer" },
        offset: {
          type: ["integer", "null"],
          minimum: 0,
        },
        limit: {
          type: ["integer", "null"],
          minimum: 1,
          maximum: 65536,
        },
        include: {
          type: ["string", "null"],
          enum: ["source", "image", "both", null],
        },
      },
      required: ["num", "offset", "limit", "include"],
    }),
  },
  {
    name: "read_logic",
    description: toolDescription(
      "read_logic",
      "Disassemble logic `num` to editable, byte-identical source with said() words resolved. `offset`/`limit` page source lines; null paging uses offset 0 and a 65536-character source budget. Fails for absent or invalid resources.",
    ),
    parameters: parameterDescriptions("read_logic", {
      type: "object",
      additionalProperties: false,
      properties: {
        num: { type: "integer" },
        offset: {
          type: ["integer", "null"],
          minimum: 0,
        },
        limit: {
          type: ["integer", "null"],
          minimum: 1,
          maximum: 65536,
        },
      },
      required: ["num", "offset", "limit"],
    }),
  },
  {
    name: "read_words",
    description: toolDescription(
      "read_words",
      "Inspect parser words and synonym groups by word ID. `prefix` or `exact` narrows the words; `offset` and `limit` page the groups (null: 0 and up to 65536). The compiled WORDS determines what said() can match.",
    ),
    parameters: parameterDescriptions("read_words", {
      type: "object",
      additionalProperties: false,
      properties: {
        exact: {
          type: ["string", "null"],
        },
        offset: {
          type: ["integer", "null"],
          minimum: 0,
        },
        limit: {
          type: ["integer", "null"],
          minimum: 1,
          maximum: 65536,
        },
        prefix: {
          type: ["string", "null"],
        },
      },
      required: ["prefix", "exact", "offset", "limit"],
    }),
  },
  {
    name: "read_view",
    description: toolDescription(
      "read_view",
      "Inspect compiled view `num`: labeled contact sheet, per-cel size and EGA color usage, and the resource `revision` accepted by patch tools. `cels` selects a cel subset ({loop,cel}); `rows` returns exact EGA hex rows for the selection, or every cel when `cels` is null, within a 65536-pixel budget. Large `rows` results evict to a paged diagnostic. Fails for absent or invalid resources.",
    ),
    parameters: parameterDescriptions("read_view", {
      type: "object",
      additionalProperties: false,
      properties: {
        num: { type: "integer" },
        cels: {
          type: ["array", "null"],
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              loop: { type: "integer", minimum: 0, maximum: 254 },
              cel: { type: "integer", minimum: 0, maximum: 254 },
            },
            required: ["loop", "cel"],
          },
        },
        rows: { type: ["boolean", "null"] },
      },
      required: ["num", "cels", "rows"],
    }),
  },
  {
    name: "write_view",
    description: toolDescription(
      "write_view",
      `Compile and replace view \`num\` from \`source\`. ${VIEW_SOURCE_DOC}
Returns the compiled contact sheet (a large view shows 32 sampled cels). Prefer write_view for tiny geometric props under ~14px tall (pennants, small signs, simple doors). To change rows or colours of an existing view, use edit_cels. Failure stores nothing and lists every mistake; when it names cels to correct, send only those cels.`,
    ),
    parameters: parameterDescriptions("write_view", {
      type: "object",
      additionalProperties: false,
      properties: {
        num: { type: "integer", minimum: 0, maximum: 255 },
        source: { type: "string" },
      },
      required: ["num", "source"],
    }),
  },
  {
    name: "finish",
    description: toolDescription(
      "finish",
      "Finish authoring and resume the running game. Validates first: every game test runs as your changes leave it, against the current resources, and a session's first finish also boots the world in simulation (ego spawn, room display, modal handling). Finish starts with the test status. testReasons needs one entry for each red test, including tests that were already red, saying why it stays red, and one for each existing test this turn changed or deleted, saying why it changed. The creator sees each entry as `test: reason`. Never weaken or delete a test on your own to make it pass: fix the game, or leave it red and say why. When the creator asks to change or delete a test, make that change; review shows it on its own line for the creator to apply.",
    ),
    parameters: parameterDescriptions("finish", {
      type: "object",
      additionalProperties: false,
      properties: {
        testReasons: {
          type: ["array", "null"],
          description:
            "One entry per red or changed test: test is its exact name, reason is a short plain sentence for the creator. Null when every test passes and no existing test changed.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              test: { type: "string" },
              reason: { type: "string" },
            },
            required: ["test", "reason"],
          },
        },
      },
      required: ["testReasons"],
    }),
  },
  {
    name: "write_objects",
    description: toolDescription(
      "write_objects",
      "Compile the OBJECT inventory table. `mode` replace (default) writes the complete table from `objects` (`startingRoom`: 255 carried, 1..254 in that room, 0 inactive); `mode` merge updates one item from `item` while preserving other IDs. Null `item.id` appends, `item.location` is carried, room or inactive, and `item.room` (1..254) applies only to a room location. Live ownership is unchanged; game logic changes it.",
    ),
    parameters: parameterDescriptions("write_objects", {
      type: "object",
      additionalProperties: false,
      properties: {
        mode: { type: ["string", "null"], enum: ["replace", "merge", null] },
        objects: {
          type: ["array", "null"],
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              name: { type: "string" },
              startingRoom: {
                type: ["integer", "null"],
                minimum: 0,
                maximum: 255,
              },
            },
            required: ["name", "startingRoom"],
          },
        },
        item: {
          type: ["object", "null"],
          additionalProperties: false,
          properties: {
            id: { type: ["integer", "null"], minimum: 0, maximum: 255 },
            name: { type: "string" },
            location: { type: "string", enum: ["carried", "room", "inactive"] },
            room: { type: ["integer", "null"], minimum: 1, maximum: 254 },
          },
          required: ["id", "name", "location", "room"],
        },
      },
      required: ["mode", "objects", "item"],
    }),
  },
  {
    name: "write_sound",
    description: toolDescription(
      "write_sound",
      "Compile and replace four-channel SOUND `num` from `tracks`: three tone voices and one noise voice. The PC speaker plays the first track alone. Durations use 60 Hz ticks; attenuation 0 is loudest and 15 silent. Notes accept MIDI, names, rest, or raw frequency divisors.",
    ),
    parameters: parameterDescriptions("write_sound", {
      type: "object",
      additionalProperties: false,
      properties: {
        num: {
          type: "integer",
        },
        tracks: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              notes: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    note: {
                      type: ["integer", "string", "null"],
                    },
                    duration: {
                      type: "integer",
                    },
                    freqDivisor: {
                      type: ["integer", "null"],
                    },
                    attenuation: {
                      type: ["integer", "null"],
                    },
                  },
                  required: ["note", "duration", "freqDivisor", "attenuation"],
                },
              },
            },
            required: ["notes"],
          },
        },
      },
      required: ["num", "tracks"],
    }),
  },
  {
    name: "read_plan",
    description: toolDescription(
      "read_plan",
      "Inspect game resources and authored intent, including staged edits. `filter` is all, rooms, objects, words, intent or slots (null: all); slots lists occupied ranges and next free IDs, narrowed by `kind` (logic, picture, view, sound, null for all). With intent, `section` (rooms, facts, quests or bindings) plus `name` selects one entry or `offset`/`limit` pages entries (null: all up to 65536). Inventory locations are definitions; use read_room for live inventory. This indexes resources and does not prove puzzle behavior.",
    ),
    parameters: parameterDescriptions("read_plan", {
      type: "object",
      additionalProperties: false,
      properties: {
        section: {
          type: ["string", "null"],
          enum: ["rooms", "facts", "quests", "bindings", null],
        },
        name: {
          type: ["string", "null"],
        },
        offset: {
          type: ["integer", "null"],
          minimum: 0,
        },
        filter: {
          type: ["string", "null"],
        },
        kind: {
          type: ["string", "null"],
          enum: ["logic", "picture", "view", "sound", null],
        },
        limit: { type: ["integer", "null"], minimum: 1, maximum: 65536 },
      },
      required: ["filter", "section", "name", "offset", "kind", "limit"],
    }),
  },
  {
    name: "playtest_room",
    description: toolDescription(
      "playtest_room",
      "Run a bounded isolated playtest of `room` against staged resources. `steps` are command, move, enter, wait, key, direction, walkTo (position), walkPath (target region), walkWaypoints (explicit route) or answer; answer queues a get.string/get.num reply without advancing a cycle and requires null ticks/captureTicks; `expect` asserts room, inventory, flags, variables, a printed message (`printed`) and visible text (`text`). Null `spawnX`/`spawnY` use initialized ego; null steps checks its footprint. captureTicks samples completed ticks within that step into a composed animation sheet (at most 9 checkpoints total across all steps in a scenario). `fromLiveCheckpoint` restores the paused live game's captured checkpoint instead of booting. A print() window stops the game until it is dismissed: after a room that prints on entry, or a command that prints, add an enter step before the next walk, wait or command. Navigation returns typed outcomes in steps[].navigation and stops for explicit modal input. Navigation steps default to 600 logic cycles, bounded by the remaining scenario budget; host polls, logic cycles and eligible movement updates are reported separately. Null `cycleBudget` (600, including setup) and `instructionBudget` (50000) bound the run. An exit to a room the world plan declares reports `reached_planned_room` (success: the room is built when the player arrives); an unplanned missing destination reports `needs_authoring`.",
    ),
    parameters: parameterDescriptions("playtest_room", {
      type: "object",
      additionalProperties: false,
      properties: {
        cycleBudget: {
          type: ["integer", "null"],
          minimum: 1,
          maximum: 60000,
        },
        instructionBudget: {
          type: ["integer", "null"],
          minimum: 1,
          maximum: 1000000,
        },
        steps: PLAYTEST_STEPS_SCHEMA,
        expect: PLAYTEST_EXPECT_SCHEMA,
        room: {
          type: "integer",
        },
        spawnX: {
          type: ["integer", "null"],
        },
        spawnY: {
          type: ["integer", "null"],
        },
        fromLiveCheckpoint: {
          type: ["boolean", "null"],
        },
      },
      required: [
        "room",
        "spawnX",
        "spawnY",
        "steps",
        "expect",
        "cycleBudget",
        "instructionBudget",
        "fromLiveCheckpoint",
      ],
    }),
  },
];
