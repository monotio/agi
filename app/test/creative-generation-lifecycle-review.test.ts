import assert from "node:assert/strict";
import { test } from "node:test";
import { waitUntil } from "./async.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { encodePngRgb } from "../../src/picture/png.ts";
import type { CreativeSource } from "../../src/creative/catalog.ts";
import { createOpenAiImageProvider } from "../src/studio/creative/openaiImageProvider.ts";
import type { CreativeImageProvider } from "../src/studio/creative/imageProvider.ts";
import {
  createCreativeGeneration,
  type CreativeGenerationContext,
  type CreativeGenerationHost,
  type CreativeGenerationInput,
} from "../src/studio/creative/creativeGeneration.ts";

const input: CreativeGenerationInput = {
  kind: "generate",
  role: "room",
  model: "gpt-image-2",
  prompt: "A lighthouse",
  size: "1024x1024",
  quality: "low",
  background: "opaque",
};
const encodedBytes = encodePngRgb(1, 1, new Uint8Array([1, 2, 3]));
const pixels = new Uint8Array([1, 2, 3, 255]);
const encoded = {
  hash: sha256Hex(encodedBytes),
  byteLength: encodedBytes.length,
  mime: "image/png",
};
const normalized = {
  blob: { hash: sha256Hex(pixels), byteLength: pixels.length, mime: "application/x-rgba8" },
  format: "rgba8-srgb-unpremultiplied-v1" as const,
  width: 1,
  height: 1,
};
const source: CreativeSource = {
  format: "agi.creative-source",
  version: 1,
  identity: { id: "generated", incarnation: "instance", revision: 0 },
  encoded,
  normalized,
  availability: "original",
  origin: { kind: "import", title: "Generated" },
};

function setup() {
  const context: CreativeGenerationContext = {
    workspaceId: "ws",
    closed: false,
    busy: false,
    lifetime: "life",
    generation: 1,
    revision: "native",
    authoring: "source",
    draftRevision: 0,
    workspaceVersion: 0,
  };
  let current = context;
  const real = createOpenAiImageProvider({ credentials: () => "never-sent" });
  let staged = 0;
  const provider: CreativeImageProvider = {
    models: real.models,
    busy: false,
    prepare: (request) => real.prepare(request),
    submit: async (prepared) => ({
      summary: prepared.summary,
      encoded,
      encodedBytes,
      width: 1,
      height: 1,
      format: "png",
      transparent: false,
      usage: {},
      requestId: "scripted",
      created: 0,
    }),
  };
  const host: CreativeGenerationHost = {
    context: async () => ({ ...current }),
    sources: () => [],
    board: () => [],
    material: async () => null,
    raster: async () => null,
    hasCredential: () => true,
    openSettings: () => {},
    intakeOffer: async () => ({
      format: "png",
      sourceWidth: 1,
      sourceHeight: 1,
      orientation: 1,
      encoded,
      encodedBytes,
      normalized,
      pixels,
    }),
    stageGenerated: async () => {
      staged++;
      current = { ...current, workspaceVersion: current.workspaceVersion + 1 };
      return source;
    },
  };
  return {
    host,
    provider,
    get staged() {
      return staged;
    },
    context,
  };
}

test("disposing during asynchronous review cannot restore a live reviewed request", async () => {
  const h = setup();
  let release!: (value: CreativeGenerationContext) => void;
  const waiting = new Promise<CreativeGenerationContext>((resolve) => {
    release = resolve;
  });
  h.host.context = () => waiting;
  const controller = createCreativeGeneration(h);
  const pending = controller.prepareReview(input);
  assert.equal(controller.phase, "preparing");
  controller.dispose();
  release(h.context);
  await pending;
  assert.equal(controller.disposed, true);
  assert.equal(controller.review, null, "closed panel must not retain a late review");
  assert.equal(controller.phase, "compose");
});

test("a late earlier preparation cannot replace the newer request review", async () => {
  const h = setup();
  let release!: (value: CreativeGenerationContext) => void;
  const waiting = new Promise<CreativeGenerationContext>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  h.host.context = async () => (++calls === 1 ? waiting : { ...h.context });
  const controller = createCreativeGeneration(h);
  const earlier = controller.prepareReview({ ...input, prompt: "Earlier request" });
  await controller.prepareReview({ ...input, prompt: "Newer request" });
  release(h.context);
  await earlier;
  assert.equal(
    controller.review?.summary.prompt,
    "Newer request",
    "the latest admitted review owns the panel",
  );
  controller.dispose();
});

test("successful staging consumes the offer when its own write advances the workspace", async () => {
  const h = setup();
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  await controller.submit();
  assert.equal(controller.phase, "offer");
  await controller.useImage();
  assert.equal(h.staged, 1);
  assert.equal(controller.failure, null, "the admitted write's change is not foreign supersession");
  assert.equal(controller.offer, null, "an already-staged image cannot remain a reusable offer");
  assert.equal(controller.phase, "compose");
  controller.dispose();
});

test("a context read failing after successful staging cannot leave a reusable offer", async () => {
  const h = setup();
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  await controller.submit();
  const stage = h.host.stageGenerated;
  h.host.stageGenerated = async (use) => {
    const result = await stage(use);
    h.host.context = async () => {
      throw new Error("Workspace context temporarily unavailable");
    };
    return result;
  };
  await controller.useImage();
  assert.equal(h.staged, 1);
  assert.equal(controller.offer, null, "the successful stage receipt consumes the offer");
  assert.equal(controller.review, null);
  assert.equal(controller.phase, "compose");
  controller.dispose();
});

test("cancelling during post-submit context check cannot publish a late offer", async () => {
  const h = setup();
  let releaseContext!: (value: CreativeGenerationContext) => void;
  let contextCalls = 0;
  h.host.context = async () => {
    contextCalls++;
    // Calls 1-2: prepareReview; calls 3-4: pre-submit checks; call 5: post-submit check.
    if (contextCalls === 5) {
      return await new Promise<CreativeGenerationContext>((resolve) => {
        releaseContext = resolve;
      });
    }
    return { ...h.context };
  };
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  const pending = controller.submit();
  await waitUntil(() => contextCalls >= 5, "post-submit context check did not start");
  assert.equal(controller.phase, "submitting");
  controller.cancel();
  assert.equal(controller.phase, "compose");
  releaseContext({ ...h.context });
  await pending;
  assert.equal(controller.phase, "compose", "cancelled submit must not publish a late offer");
  assert.equal(controller.offer, null);
  assert.equal(controller.review, null);
  controller.dispose();
});

test("disposing during post-submit context check cannot publish a late offer", async () => {
  const h = setup();
  let releaseContext!: (value: CreativeGenerationContext) => void;
  let contextCalls = 0;
  h.host.context = async () => {
    contextCalls++;
    if (contextCalls === 5) {
      return await new Promise<CreativeGenerationContext>((resolve) => {
        releaseContext = resolve;
      });
    }
    return { ...h.context };
  };
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  const pending = controller.submit();
  await waitUntil(() => contextCalls >= 5, "post-submit context check did not start");
  controller.dispose();
  releaseContext({ ...h.context });
  await pending;
  assert.equal(controller.disposed, true);
  assert.equal(controller.phase, "compose", "disposed controller must never enter offer phase");
  assert.equal(controller.offer, null);
  assert.equal(controller.review, null);
});

test("a lifetime change during submit drops the arrived result instead of keeping a stale offer", async () => {
  const h = setup();
  let current = { ...h.context };
  h.host.context = async () => ({ ...current });
  const baseSubmit = h.provider.submit;
  h.provider.submit = async (prepared, options) => {
    current = { ...current, lifetime: "life-2" };
    return baseSubmit(prepared, options);
  };
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  await controller.submit();
  assert.equal(controller.phase, "compose", "a moved lifetime drops the offer cleanly");
  assert.equal(controller.offer, null);
  assert.equal(controller.failure?.reason, "closed");
  controller.dispose();
});

test("dismissing an edit offer while eager decode is in flight cannot clobber a newer review", async () => {
  const h = setup();
  const baseAsset: CreativeSource = {
    ...source,
    identity: { id: "base", incarnation: "inc-base", revision: 0 },
  };
  h.host.material = async () => ({ record: baseAsset, encoded: encodedBytes });
  h.host.raster = async () => ({ record: baseAsset, pixels });
  let rejectDecode!: (error: Error) => void;
  h.host.intakeOffer = () =>
    new Promise((_resolve, reject) => {
      rejectDecode = reject;
    });
  const controller = createCreativeGeneration(h);
  await controller.prepareReview({
    ...input,
    kind: "edit",
    asset: baseAsset.identity,
    selection: { x: 0, y: 0, width: 1, height: 1 },
  });
  const pendingSubmit = controller.submit();
  await waitUntil(() => controller.phase === "offer", "offer did not land");
  controller.dismissOffer();
  assert.equal(controller.phase, "compose");
  await controller.prepareReview({ ...input, prompt: "Fresh request" });
  assert.equal(controller.phase, "review");
  rejectDecode(new Error("late decode failure"));
  await pendingSubmit;
  assert.equal(controller.phase, "review");
  assert.equal(controller.review?.summary.prompt, "Fresh request");
  assert.equal(controller.notice, "", "late eager decode must not overwrite the new review notice");
  assert.equal(controller.failure, null);
  controller.dispose();
});

test("cancelling and dismissing while useImage is in flight cannot restore illegal offer phase", async () => {
  const h = setup();
  let rejectStage!: (error: Error) => void;
  h.host.stageGenerated = () =>
    new Promise((_resolve, reject) => {
      rejectStage = reject;
    });
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  await controller.submit();
  const pendingUse = controller.useImage();
  await waitUntil(() => controller.phase === "using", "stage did not enter using");
  await new Promise((resolve) => setImmediate(resolve));
  controller.cancel();
  assert.equal(controller.phase, "offer");
  controller.dismissOffer();
  assert.equal(controller.phase, "compose");
  assert.equal(controller.offer, null);
  rejectStage(new Error("aborted stage"));
  await pendingUse;
  assert.equal(
    controller.phase,
    "compose",
    "late useImage rejection must not leave offer phase with null offer",
  );
  assert.equal(controller.offer, null);
  assert.equal(controller.failure, null);
  controller.dispose();
});

test("cancelling during useImage pre-stage context check prevents staging from running", async () => {
  const h = setup();
  let releaseContext!: (value: CreativeGenerationContext) => void;
  let contextCalls = 0;
  h.host.context = async () => {
    contextCalls++;
    // Calls 1-5: prepareReview + submit; call 6: first useImage context check; call 7: pre-stage check.
    if (contextCalls === 7) {
      return await new Promise<CreativeGenerationContext>((resolve) => {
        releaseContext = resolve;
      });
    }
    return { ...h.context };
  };
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  await controller.submit();
  const pendingUse = controller.useImage();
  await waitUntil(() => contextCalls >= 7, "pre-stage context check did not start");
  controller.cancel();
  releaseContext({ ...h.context });
  await pendingUse;
  assert.equal(h.staged, 0, "a cancelled stage must never invoke host.stageGenerated");
  assert.equal(controller.phase, "offer");
  controller.dispose();
});

test("starting a new review during post-stage advisory context read is not clobbered", async () => {
  const h = setup();
  let releaseAdvisory!: (value: CreativeGenerationContext) => void;
  let stagedDone = false;
  const baseStage = h.host.stageGenerated;
  h.host.stageGenerated = async (use) => {
    const result = await baseStage(use);
    stagedDone = true;
    return result;
  };
  let advisoryPending = false;
  h.host.context = async () => {
    if (stagedDone && !advisoryPending) {
      advisoryPending = true;
      return await new Promise<CreativeGenerationContext>((resolve) => {
        releaseAdvisory = resolve;
      });
    }
    return { ...h.context };
  };
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  await controller.submit();
  const pendingUse = controller.useImage();
  await waitUntil(() => advisoryPending, "post-stage advisory context read did not start");
  assert.equal(controller.phase, "compose");
  await controller.prepareReview({ ...input, prompt: "Next request" });
  assert.equal(controller.phase, "review");
  releaseAdvisory({ ...h.context, closed: true });
  await pendingUse;
  assert.equal(controller.phase, "review");
  assert.equal(controller.failure, null, "old advisory read must not refuse the new review");
  assert.equal(controller.notice, "");
  controller.dispose();
});

test("a late cancelled submit cannot clear the partial image of a newer submit", async () => {
  const h = setup();
  let releaseFirst!: () => void;
  let emitSecondPartial!: (bytes: Uint8Array) => void;
  let releaseSecond!: () => void;
  let submits = 0;
  h.provider.submit = (prepared, options) => {
    submits++;
    const num = submits;
    return new Promise((resolve) => {
      const done = () =>
        resolve({
          summary: prepared.summary,
          encoded,
          encodedBytes,
          width: 1,
          height: 1,
          format: "png",
          transparent: false,
          usage: {},
          requestId: `req-${num}`,
          created: 0,
        });
      if (num === 1) {
        releaseFirst = done;
      } else {
        emitSecondPartial = (bytes) => options?.onPartial?.(bytes);
        releaseSecond = done;
      }
    });
  };
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  const first = controller.submit();
  await waitUntil(() => submits >= 1, "first submit did not start");
  controller.cancel();
  await controller.prepareReview({ ...input, prompt: "Second" });
  const second = controller.submit();
  await waitUntil(() => submits >= 2, "second submit did not start");
  const partial = Uint8Array.of(9, 8, 7);
  emitSecondPartial(partial);
  assert.equal(controller.partialImage, partial);
  releaseFirst();
  await first;
  assert.equal(
    controller.partialImage,
    partial,
    "late settlement of cancelled submit must not clear active partial image",
  );
  releaseSecond();
  await second;
  controller.dispose();
});

test("a cancelled stage whose host write still commits consumes the offer to prevent double-staging", async () => {
  const h = setup();
  let finishStage!: () => void;
  let stageStarted = false;
  const baseStage = h.host.stageGenerated;
  h.host.stageGenerated = async (use) => {
    stageStarted = true;
    await new Promise<void>((resolve) => {
      finishStage = resolve;
    });
    return baseStage(use);
  };
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  await controller.submit();
  const pendingUse = controller.useImage();
  await waitUntil(() => stageStarted, "host stage write did not start");
  controller.cancel();
  assert.equal(controller.phase, "offer");
  finishStage();
  await pendingUse;
  assert.equal(h.staged, 1);
  assert.equal(controller.phase, "compose", "committed write must consume the offer");
  assert.equal(controller.offer, null, "offer cannot remain usable for double-staging");
  controller.dispose();
});

test("cancelling while a host write is in flight locks the offer against duplicate useImage", async () => {
  const h = setup();
  let finishFirst!: () => void;
  let stageStarts = 0;
  const baseStage = h.host.stageGenerated;
  h.host.stageGenerated = async (use) => {
    stageStarts++;
    if (stageStarts === 1) {
      await new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
    }
    return baseStage(use);
  };
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  await controller.submit();
  const firstUse = controller.useImage();
  await waitUntil(() => stageStarts === 1, "first host write did not start");
  controller.cancel();
  // Calling useImage() again before the first admitted host write settles must NOT start a second write.
  await controller.useImage();
  assert.equal(
    stageStarts,
    1,
    "duplicate host write must not start while first write is unsettled",
  );
  assert.equal(controller.failure?.reason, "busy");
  finishFirst();
  await firstUse;
  assert.equal(h.staged, 1, "at most one write may commit for one offer");
  assert.equal(controller.phase, "compose");
  assert.equal(controller.offer, null);
  controller.dispose();
});

test("cancelling a host write that rejects unlocks the offer for one clean retry", async () => {
  const h = setup();
  let rejectFirst!: (error: Error) => void;
  let stageStarts = 0;
  const baseStage = h.host.stageGenerated;
  h.host.stageGenerated = async (use) => {
    stageStarts++;
    if (stageStarts === 1) {
      return await new Promise((_resolve, reject) => {
        rejectFirst = reject;
      });
    }
    return baseStage(use);
  };
  const controller = createCreativeGeneration(h);
  await controller.prepareReview(input);
  await controller.submit();
  const firstUse = controller.useImage();
  await waitUntil(() => stageStarts === 1, "first host write did not start");
  controller.cancel();
  await controller.useImage();
  assert.equal(stageStarts, 1, "retry is blocked until the cancelled write settles");
  rejectFirst(new Error("aborted"));
  await firstUse;
  assert.equal(controller.phase, "offer");
  await controller.useImage();
  assert.equal(h.staged, 1, "after rejected abort, one clean retry stages once");
  assert.equal(controller.phase, "compose");
  controller.dispose();
});

for (const action of ["cancel", "dispose"] as const) {
  test(`${action} in the same turn as provider resolution still settles actual spend on the account`, async () => {
    const h = setup();
    let releaseSubmit!: () => void;
    let submitStarted = false;
    const baseSubmit = h.provider.submit;
    h.provider.submit = (prepared, options) => {
      submitStarted = true;
      return new Promise((resolve) => {
        releaseSubmit = () => {
          void baseSubmit(prepared, options).then((base) =>
            resolve({
              ...base,
              usage: { inputTextTokens: 0, inputImageTokens: 0, outputTokens: 100_000 },
            }),
          );
        };
      });
    };
    const settlements: Array<{ offer: unknown; amount: number }> = [];
    let accountSpent = 0;
    h.host.startRequest = () => (settledOffer) => {
      const amount = settledOffer === null ? 0 : 3;
      accountSpent += amount;
      settlements.push({ offer: settledOffer, amount });
      return {
        amount: accountSpent,
        priceKnown: true,
        incomplete: settledOffer === null,
        budget: 5,
      };
    };
    const controller = createCreativeGeneration(h);
    await controller.prepareReview(input);
    const pending = controller.submit();
    await waitUntil(() => submitStarted, "provider.submit did not start");
    // Resolve the provider promise and cancel/dispose in the same turn.
    releaseSubmit();
    if (action === "cancel") controller.cancel();
    else controller.dispose();
    await pending;
    assert.equal(settlements.length, 1, "settlement must run exactly once");
    assert.notEqual(
      settlements[0]?.offer,
      null,
      "actual provider offer must not be replaced by null",
    );
    assert.equal(accountSpent, 3, "provider-reported charge must be recorded on the account");
    if (action === "dispose") {
      assert.equal(controller.disposed, true);
      assert.equal(controller.offer, null);
    } else {
      assert.equal(controller.spend?.amount, 3);
      assert.equal(controller.spend?.incomplete, false);
      controller.dispose();
    }
  });
}

test("a throwing currentSpend still settles startRequest, and dispose inside settlement never revives submitting", async () => {
  // Subcase A: currentSpend throws after startRequest returns a settle callback.
  {
    const h = setup();
    let settleCalls = 0;
    h.host.startRequest = () => () => {
      settleCalls++;
      return { amount: 0, priceKnown: true, incomplete: true, budget: 5 };
    };
    h.host.currentSpend = () => {
      throw new Error("spend read boom");
    };
    const controller = createCreativeGeneration(h);
    await controller.prepareReview(input);
    await controller.submit();
    assert.equal(settleCalls, 1, "throwing currentSpend must still settle startRequest once");
    assert.equal(controller.phase, "compose");
    controller.dispose();
  }

  // Subcase B: settle callback synchronously disposes the controller.
  {
    const h = setup();
    const controller = createCreativeGeneration(h);
    let settleCalls = 0;
    h.host.startRequest = () => () => {
      settleCalls++;
      controller.dispose();
      return { amount: 1, priceKnown: true, incomplete: false, budget: 5 };
    };
    await controller.prepareReview(input);
    await controller.submit();
    assert.equal(settleCalls, 1, "settlement must not be invoked twice when it disposes");
    assert.equal(controller.disposed, true, "dispose inside settlement must not be reverted");
    assert.equal(controller.phase, "compose");
    assert.equal(controller.offer, null);
  }
});

test("an edit preview marks offerStale when a shared mutable host context drifts during eager decode", async () => {
  const h = setup();
  const baseAsset: CreativeSource = {
    ...source,
    identity: { id: "base", incarnation: "inc-base", revision: 0 },
  };
  const sharedContext = { ...h.context };
  h.host.context = async () => sharedContext;
  h.host.material = async () => ({ record: baseAsset, encoded: encodedBytes });
  h.host.raster = async () => ({ record: baseAsset, pixels });
  const baseIntake = h.host.intakeOffer!;
  h.host.intakeOffer = async (ofr, signal) => {
    sharedContext.draftRevision += 1;
    return baseIntake(ofr, signal);
  };
  const controller = createCreativeGeneration(h);
  await controller.prepareReview({
    ...input,
    kind: "edit",
    asset: baseAsset.identity,
    selection: { x: 0, y: 0, width: 1, height: 1 },
  });
  await controller.submit();
  assert.equal(controller.phase, "offer");
  assert.equal(
    controller.offerStale,
    true,
    "shared mutable host context drift during eager decode must mark offerStale",
  );
  assert.equal(controller.editComposite(), null);
  controller.dispose();
});

test("budget choices survive submit cancellation and post-stage advisory read publishes consumption immediately", async () => {
  // Subcase A: stopBudget() during submitting stays stopped after cancel().
  {
    const h = setup();
    let submitStarted = false;
    h.provider.submit = (_prepared, options) => {
      submitStarted = true;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    };
    h.host.currentSpend = () => ({ amount: 5, priceKnown: true, incomplete: false, budget: 5 });
    h.host.startRequest = () => () => ({
      amount: 5,
      priceKnown: true,
      incomplete: true,
      budget: 5,
    });
    const controller = createCreativeGeneration(h);
    await controller.prepareReview(input);
    const pending = controller.submit();
    await waitUntil(() => submitStarted, "submit did not start");
    assert.equal(controller.budgetPaused, true);
    controller.stopBudget();
    assert.equal(controller.budgetPaused, false);
    controller.cancel();
    await pending;
    assert.equal(
      controller.budgetPaused,
      false,
      "cancellation settlement must preserve stopBudget() choice",
    );
    controller.dispose();
  }

  // Subcase B: post-stage consumption publishes immediately and advisory completion keeps newer budget.
  {
    const h = setup();
    let budgetLimit = 1;
    h.host.startRequest = () => () => ({
      amount: 1,
      priceKnown: true,
      incomplete: false,
      budget: budgetLimit,
    });
    h.host.continueBudget = () => {
      budgetLimit = 3;
      return budgetLimit;
    };
    let releaseAdvisory!: (ctx: CreativeGenerationContext) => void;
    let stagedDone = false;
    let advisoryPending = false;
    const baseStage = h.host.stageGenerated;
    h.host.stageGenerated = async (use) => {
      const result = await baseStage(use);
      stagedDone = true;
      return result;
    };
    h.host.context = async () => {
      if (stagedDone && !advisoryPending) {
        advisoryPending = true;
        return await new Promise<CreativeGenerationContext>((resolve) => {
          releaseAdvisory = resolve;
        });
      }
      return { ...h.context };
    };
    const controller = createCreativeGeneration(h);
    const seenPhases: string[] = [];
    controller.subscribe(() => seenPhases.push(controller.phase));
    await controller.prepareReview(input);
    await controller.submit();
    const pendingUse = controller.useImage();
    await waitUntil(() => advisoryPending, "advisory context read did not start");
    assert.equal(
      seenPhases.at(-1),
      "compose",
      "subscribers must observe compose immediately when staging commits",
    );
    controller.continueBudget();
    assert.equal(controller.spend?.budget, 3);
    releaseAdvisory({ ...h.context });
    await pendingUse;
    assert.equal(
      controller.spend?.budget,
      3,
      "post-stage advisory completion must not overwrite newer budget limit",
    );
    controller.dispose();
  }
});

test("mutating input.title after prepareReview admission cannot change the reviewed title", async () => {
  const h = setup();
  let releaseContext!: (value: CreativeGenerationContext) => void;
  let contextCalls = 0;
  h.host.context = async () => {
    contextCalls++;
    if (contextCalls === 1) {
      return await new Promise<CreativeGenerationContext>((resolve) => {
        releaseContext = resolve;
      });
    }
    return { ...h.context };
  };
  const controller = createCreativeGeneration(h);
  const mutableInput = { ...input, title: "Original title" };
  const pending = controller.prepareReview(mutableInput);
  mutableInput.title = "Mutated title";
  releaseContext({ ...h.context });
  await pending;
  assert.equal(controller.phase, "review");
  assert.equal(controller.review?.title, "Original title");
  controller.dispose();
});
