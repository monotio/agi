import assert from "node:assert/strict";
import { test } from "node:test";
import { roomPictureNumber } from "../src/shell/roomPictures.ts";

test("guided room preview tolerates an incomplete picture binding", () => {
  assert.equal(
    roomPictureNumber("assignn(v20, room_picture);\ndraw.pic(v20);", '{"room_picture":null}'),
    null,
  );
});
