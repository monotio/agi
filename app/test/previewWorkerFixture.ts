import assert from "node:assert/strict";
import type { PreviewWorkerInbound, PreviewWorkerOutbound } from "../src/library/gameInspection.ts";
import { createWorkerContext, type WorkerPorts } from "../src/worker/context.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import type { WorkerControl } from "../src/worker/workerProtocol.ts";

/** Only the worker transport and PNG encoding are fake; inspection runs the real Engine. */
export function installPreviewWorkerFixture(t: { after(callback: () => void): void }): void {
  const replacements = {
    Worker: class {
      onmessage?: (event: { data: PreviewWorkerOutbound }) => void;
      terminate() {}
      postMessage(data: PreviewWorkerInbound) {
        assert.ok(
          Object.keys(data).every((key) =>
            ["type", "files", "words", "profile", "legacyRoomMemory"].includes(key),
          ),
          "private project data must stay outside the preview worker",
        );
        const ports: WorkerPorts = {
          control: (message: WorkerControl) => {
            if (message.type === "gameInspection" || message.type === "gameInspectionError")
              this.onmessage?.({ data: message });
          },
          presentation: () => {},
          now: () => 0,
        };
        onWorkerMessage(createWorkerContext(ports), structuredClone(data));
      }
    },
    document: {
      createElement: () => ({
        getContext: () => ({ putImageData() {} }),
        toDataURL: () => "data:image/png;base64,iVBORw0KGgo=",
      }),
    },
    ImageData: class {},
  };
  for (const [key, value] of Object.entries(replacements)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}
