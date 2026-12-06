import assert from "node:assert/strict";
import { test } from "node:test";
import { fullscreenSupported, isFullscreen, toggleFullscreen } from "../src/play/fullscreen.ts";

const element = {} as Element;

test("full screen is offered only where the browser enables it", () => {
  assert.equal(fullscreenSupported({ fullscreenEnabled: true }), true);
  assert.equal(fullscreenSupported({ webkitFullscreenEnabled: true }), true);
  // iPhone Safari: no element full screen, so no button.
  assert.equal(fullscreenSupported({}), false);
  assert.equal(fullscreenSupported({ fullscreenEnabled: false }), false);
});

test("the play area is full screen only when it is the full-screen element", () => {
  assert.equal(isFullscreen({ fullscreenElement: element }, element), true);
  assert.equal(isFullscreen({ webkitFullscreenElement: element }, element), true);
  assert.equal(isFullscreen({ fullscreenElement: null }, element), false);
  assert.equal(isFullscreen({ fullscreenElement: {} as Element }, element), false);
  assert.equal(isFullscreen({ fullscreenElement: element }, null), false);
});

test("toggling requests full screen on the play area, then exits it", async () => {
  const calls: string[] = [];
  const doc: Parameters<typeof toggleFullscreen>[0] = {
    fullscreenElement: null,
    exitFullscreen: async () => {
      calls.push("exit");
    },
  };
  const target = {
    requestFullscreen: async () => {
      calls.push("request");
    },
  };
  await toggleFullscreen(doc, target);
  doc.fullscreenElement = target as unknown as Element;
  await toggleFullscreen(doc, target);
  assert.deepEqual(calls, ["request", "exit"]);
});

test("older Safari uses the webkit-prefixed calls", async () => {
  const calls: string[] = [];
  const doc: Parameters<typeof toggleFullscreen>[0] = {
    webkitFullscreenElement: null,
    webkitExitFullscreen: () => calls.push("webkit exit"),
  };
  const target = { webkitRequestFullscreen: () => calls.push("webkit request") };
  await toggleFullscreen(doc, target);
  doc.webkitFullscreenElement = target as unknown as Element;
  await toggleFullscreen(doc, target);
  assert.deepEqual(calls, ["webkit request", "webkit exit"]);
});

test("a refused request reaches the caller", async () => {
  const refused = new Error("not allowed");
  await assert.rejects(
    toggleFullscreen(
      { fullscreenElement: null },
      { requestFullscreen: () => Promise.reject(refused) },
    ),
    refused,
  );
});
