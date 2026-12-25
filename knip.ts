import type { KnipConfig } from "knip";
import { existsSync } from "node:fs";

// CI and ordinary contributors install only root/app. Knip can map the
// promptfoo binary to its package only after the optional evals install.
const evalsInstalled = existsSync("evals/node_modules/promptfoo/package.json");

const config: KnipConfig = {
  workspaces: {
    ".": {
      entry: [
        // node --test glob from the root `test` script.
        "test/*.test.ts",
        // Standalone capture tools run by hand; the reproduction commands are
        // documented in docs/media/README.md, not package.json.
        "scripts/benchmark-media.ts",
        "scripts/capture-feedback.ts",
        "scripts/generate-logic-cookbook.ts",
        "scripts/generate-logic-reference.ts",
        // Private-media comparison documented in docs/testing.md.
        "scripts/mame-diff.ts",
        // Spawned as a shell string by app/playwright.production.config.ts
        // (webServer command), which knip cannot resolve as an import.
        "scripts/serve-production.ts",
        // Loaded by scripts/lint-deps.mjs as a `plugin:` reporter URL.
        "scripts/dependency-report.mjs",
        // Invoked by scripts/agent-lanes/run-lane.sh from the shell.
        "scripts/agent-lanes/session.mjs",
        "scripts/agent-lanes/reply.mjs",
      ],
      project: ["src/**/*.ts", "scripts/**/*.{ts,mjs}", "test/**/*.ts", "games/**/*.ts"],
      // An AI provider's own command line, asked by scripts/agent-lanes/quota.mjs when it is there.
      ignoreBinaries: ["agy"],
    },
    app: {
      entry: [
        // index.html is resolved by the Vite plugin; the extra harness/gallery
        // pages reference their module scripts by vite-root-absolute paths
        // (`/src/...`) that knip does not follow from html entry files.
        "src/ui/gallery.ts",
        "src/studio/harness.ts",
        // The default playwright.config.ts is auto-detected; the variant
        // configs (phone/capture/production/speedrun/media) are not.
        "playwright*.config.ts",
        // Documentation captures, matched by playwright.media.config.ts.
        "e2e/media/*.media.ts",
        // Dynamically imported by specs through a URL string: the tab keyboard
        // spec, and the notice and compact-layout checks in the polish specs.
        "e2e/fixtures/studioFrameTabsReview.ts",
        "e2e/fixtures/uxPolish.ts",
        "production/**/*.spec.ts",
        // node --test glob from the app `test:app` script.
        "test/*.test.ts",
      ],
      project: ["src/**/*.{ts,vue}", "e2e/**/*.ts", "test/**/*.ts", "production/**/*.ts"],
    },
    evals: {
      ...(evalsInstalled
        ? {}
        : { ignoreDependencies: ["promptfoo"], ignoreBinaries: ["promptfoo"] }),
      entry: [
        // promptfoo TS configs referenced by `npm --prefix evals run eval`.
        "configs/*.ts",
        "tests/**/*.test.ts",
        // Loaded by promptfoo through file:// ids inside evals/configs/*.ts —
        // runtime string references knip cannot see.
        "lib/asserts.ts",
        "lib/picture-provider.ts",
        "prompts/genesis.ts",
        "providers/genesis-session.ts",
      ],
      project: ["**/*.ts"],
    },
  },
};

export default config;
