import { loadAppearance } from "../src/render/appearance.ts";
// These synchronous state-machine tests begin after platform assets are ready.
await Promise.all(["amiga-2.082", "amiga-2.202", "amiga-2.310"].map((id) => loadAppearance(id)));

import { test } from "node:test";
import assert from "node:assert/strict";
import { gameContainer, workerHarness } from "./worker-ctx.ts";
import { Engine } from "../../src/runtime/engine.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { buildSound } from "../../src/sound/build.ts";
import { AgiAudio } from "../src/audio/AgiAudio.ts";
import { createWorkerContext, type WorkerPorts } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import type { WorkerPresentation } from "../src/worker/workerProtocol.ts";

function fakeAudioContext() {
  const params = () => ({
    value: 0,
    setValueAtTime(value: number) {
      this.value = value;
    },
    linearRampToValueAtTime(value: number) {
      this.value = value;
    },
    cancelScheduledValues() {},
  });
  const node = () => ({
    connect() {},
    disconnect() {},
    start() {},
    stop() {},
  });
  return {
    state: "running",
    currentTime: 0,
    sampleRate: 48000,
    destination: {},
    addEventListener() {},
    removeEventListener() {},
    close: () => Promise.resolve(),
    createGain: () => ({ ...node(), gain: params() }),
    createOscillator: () => ({ ...node(), type: "square", frequency: params() }),
    createBuffer: (_c: number, length: number) => ({
      data: new Float32Array(length),
      getChannelData() {
        return this.data;
      },
    }),
    createBufferSource: () => ({ ...node(), buffer: null, loop: false, playbackRate: params() }),
    createBiquadFilter: () => ({ ...node(), type: "bandpass", Q: params(), frequency: params() }),
  } as unknown as AudioContext;
}

test("a second engine host in the same worker epoch keeps its sound playable", async () => {
  const presentation: WorkerPresentation[] = [];
  const ports: WorkerPorts = {
    control() {},
    presentation: (message) => presentation.push(message),
    now: () => 0,
  };
  const audio = new AgiAudio({ contextFactory: () => fakeAudioContext() });
  audio.bindStreamNamespace({ namespace: "worker", epoch: 1 });
  const deliver = (packet: Extract<WorkerPresentation, { type: "soundTick" }>) =>
    audio.outputTick({
      ...packet,
      stream: { ...packet.stream, epoch: 1 },
    });

  const firstHost = createEngineHost(createWorkerContext(ports));
  firstHost.playSound!(0, new Uint8Array());
  firstHost.soundTickOutput!([{ kind: "speaker", divisor: 2712 }], true);
  const first = presentation.find((message) => message.type === "soundTick");
  assert.ok(first?.type === "soundTick");
  deliver(first);
  assert.equal(audio.isPlaying, false, "the first host's sound completes before the rebuild");

  const secondHost = createEngineHost(createWorkerContext(ports));
  secondHost.playSound!(0, new Uint8Array());
  secondHost.soundTickOutput!([{ kind: "speaker", divisor: 2712 }], false);
  const second = presentation.filter((message) => message.type === "soundTick").at(-1);
  assert.ok(second?.type === "soundTick");
  deliver(second);
  assert.equal(audio.isPlaying, true, "the second host's first sound still plays");
  await audio.close();
});

test("another engine host cannot move an active sound to a later generation", () => {
  const presentation: WorkerPresentation[] = [];
  const ports: WorkerPorts = {
    control() {},
    presentation: (message) => presentation.push(message),
    now: () => 0,
  };
  const firstHost = createEngineHost(createWorkerContext(ports));
  firstHost.playSound!(0, new Uint8Array());
  firstHost.soundTickOutput!([{ kind: "speaker", divisor: 2712 }], false);
  const first = presentation.filter((message) => message.type === "soundTick").at(-1);
  assert.ok(first?.type === "soundTick");

  const secondHost = createEngineHost(createWorkerContext(ports));
  secondHost.playSound!(0, new Uint8Array());
  firstHost.soundTickOutput!([{ kind: "speaker", divisor: 2712 }], false);
  const next = presentation.filter((message) => message.type === "soundTick").at(-1);
  assert.ok(next?.type === "soundTick");
  assert.deepEqual(next.stream, first.stream);
});

for (const profileId of ["2.936", "amiga-2.202"] as const) {
  test(`${profileId} batches catch-up heartbeats without merging voices or completion`, () => {
    const container = gameContainer(
      ["if (!isset(f201)) { set(f201); set(f9); load.sound(0); sound(0,f200); } return;"],
      (container) =>
        container.putResource(
          "sound",
          0,
          buildSound([
            { notes: [{ freqDivisor: 226, duration: 2, attenuation: 0 }] },
            { notes: [{ freqDivisor: 300, duration: 2, attenuation: 0 }] },
          ]),
        ),
    );
    const { ctx, presentation } = workerHarness(container);
    const profile = PROFILES[profileId];
    ctx.run.engine = new Engine(container, ctx.host!, new Map(), { profile });
    ctx.fns.tickEngine();
    ctx.fns.stepHostTick(100);
    const packets = presentation.filter((message) => message.type === "soundTick");
    assert.ok(packets.length >= 3, "every discharged heartbeat carries its own position");
    assert.deepEqual(
      packets.map(({ tick }) => tick),
      packets.map((_, tick) => tick),
    );
    for (const packet of packets) assert.deepEqual(packet.stream, packets[0]!.stream);
    assert.equal(packets.at(-1)!.complete, true);
    assert.equal(ctx.run.engine.flags[200], 1, "completion remains interpreter-owned");
    if (profileId === "amiga-2.202") {
      const first = packets[0]!.outputs;
      assert.ok(
        first.some(
          (output) => output.kind === "paula" && output.channel === 0 && output.period !== null,
        ),
      );
      assert.ok(
        first.some(
          (output) => output.kind === "paula" && output.channel === 1 && output.period !== null,
        ),
      );
    }
    const oldStream = packets[0]!.stream;
    ctx.run.engine.flags[201] = 0;
    ctx.fns.tickEngine();
    ctx.run.engine.soundTick();
    const next = presentation.filter((message) => message.type === "soundTick").at(-1)!;
    assert.notDeepEqual(next.stream, oldStream);
    assert.equal(next.tick, 0);
  });
}
