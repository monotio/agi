import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  compileProjectDocuments,
  readProjectDocuments,
} from "../src/authoring/projectDocuments.ts";
import { prepareProjectEdit } from "../src/authoring/projectEdit.ts";
import { projectDocumentId } from "../src/authoring/projectContent.ts";
import { projectLogicReader } from "../src/authoring/projectLogicText.ts";
import { ProjectModel } from "../src/authoring/projectModel.ts";
import { createContainer, openContainer } from "../src/container/container.ts";
import { sha256Hex } from "../src/crypto.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { createPackedGame, PACKED_PROFILE } from "./packedGame.ts";

test("a letter typed in a large packed game reads each part a few times and hashes only the change", () => {
  const files = Object.fromEntries(
    createPackedGame({ logics: 40, pictures: 40, views: 20, lines: 12 }),
  );
  const { documents, diagnostics } = readProjectDocuments({ files, profileId: PACKED_PROFILE });
  assert.deepEqual(diagnostics, []);
  assert.equal(Object.keys(documents).filter((key) => key.includes(":")).length, 100);
  const build = compileProjectDocuments({ files, documents, profileId: PACKED_PROFILE });
  let hashed = 0;
  const model = new ProjectModel({
    documents,
    build,
    digest: (bytes) => {
      hashed++;
      return sha256Hex(bytes);
    },
  });
  const source = projectLogicReader(documents, PROFILES[PACKED_PROFILE]).text("logic:5")!;
  const type = (text: string) => {
    const changes = [{ key: "logic:5", content: `// ${text}\n${source}` }];
    const prepared = prepareProjectEdit({
      model,
      proposal: model.propose(model.capture(), "Typing", changes),
      profileId: PACKED_PROFILE,
      policy: {},
    });
    assert.equal(prepared.status, "ready", JSON.stringify(prepared.diagnostics));
    return prepared;
  };
  type("a");
  const container = Object.getPrototypeOf(createContainer()) as ReturnType<typeof createContainer>;
  const reads = mock.method(container, "getResource");
  hashed = 0;
  const { application } = type("ab");
  // Empty numbers are looked up too; only a present part is unpacked.
  const unpacked = reads.mock.calls.filter(({ result }) => result != null).length;
  reads.mock.restore();
  assert.ok(unpacked <= 3 * 100, `${unpacked} parts unpacked for one letter in a game of 100`);
  // The changed LOGIC and the list of all parts, once as typed and once as built.
  assert.ok(hashed <= 4, `${hashed} documents hashed for one letter in a game of 100`);
  assert.equal(
    application.documentId,
    projectDocumentId(application.proposal.documents(), sha256Hex),
  );
});

test("a packed game opens with the bytes that were packed", () => {
  const container = openContainer(
    createPackedGame({ logics: 3, pictures: 3, views: 3, lines: 40 }),
  );
  const picture = container.getResource("picture", 2)!;
  assert.deepEqual([...picture.slice(0, 5)], [0xf0, 2, 0xf6, 2, 0]);
  assert.equal(picture.length, 3 + 40 * 12 * 3);
  assert.equal(picture.at(-1), 0xff);
});
