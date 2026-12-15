import { createApp, inject } from "vue";
import App from "../../src/App.vue";
import { engineKey, type EngineApi } from "../../src/engine/engineContext.ts";
import { shellBridgeKey, type ShellBridge } from "../../src/shell/shellBridge.ts";
import "../../src/styles/tokens.css";
import "../../src/ui/motion.css";
import "../../src/styles/ui.css";
import "../../src/styles/app.css";

export function mountLifecycleApp(onEngine?: (engine: EngineApi) => void) {
  let engine: EngineApi | null = null;
  let shell: ShellBridge | null = null;
  const app = createApp(App);
  app.mixin({
    beforeMount() {
      if (!engine) {
        engine = inject(engineKey, null);
        if (engine) onEngine?.(engine);
      }
      shell ??= inject(shellBridgeKey, null);
    },
  });
  app.mount("#app");
  if (!engine || !shell) throw new Error("The shell has not provided the engine and bridge.");
  return { engine: engine as EngineApi, shell: shell as ShellBridge, unmount: () => app.unmount() };
}
