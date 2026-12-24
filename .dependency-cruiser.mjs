import { STUDIO_AUTHORING_MODULES, STUDIO_MODULES } from "./scripts/deferred-modules.mjs";

/** @type {import('dependency-cruiser').IConfiguration} */
export default {
  forbidden: [
    {
      name: "engine-not-to-shell",
      comment:
        "app/src/engine/ works without the page around it. Pass the value in from the shell.",
      severity: "error",
      from: { path: "^app/src/engine/" },
      to: { path: "^app/src/shell/" },
    },
    {
      // AGENTS.md, Architecture rules: no runtime import cycles in src/ or
      // app/src/. Only cycles where every edge is a runtime import are errors:
      // a cycle closed by an `import type` edge is erased at compile time and
      // carries no module-init-order risk.
      name: "no-circular",
      comment: "Move what both modules need into a third one, or use `import type` for a type.",
      severity: "error",
      from: { path: "^(?:src|app/src)/" },
      to: {
        circular: true,
        viaOnly: { dependencyTypesNot: ["type-only"] },
      },
    },
    {
      // AGENTS.md, Architecture rules: app/ imports src/, never the reverse.
      name: "src-not-to-app",
      comment: "The engine never imports the app. Move the shared code to src/.",
      severity: "error",
      from: { path: "^src/" },
      to: { path: "^app/" },
    },
    {
      // AGENTS.md, Architecture rules: src/ runs in the browser, a Web Worker and Node with zero
      // runtime dependencies — no node:* core modules and no package imports;
      // platform access is injected. (Test/script folders live outside src/.)
      name: "src-no-platform-modules",
      comment: "src/ has no dependencies. Take platform access as a parameter and pass it in.",
      severity: "error",
      from: { path: "^src/" },
      to: {
        dependencyTypes: [
          "core",
          "npm",
          "npm-dev",
          "npm-optional",
          "npm-peer",
          "npm-bundled",
          "npm-no-pkg",
          "npm-unknown",
        ],
      },
    },
    {
      // AGENTS.md, Architecture rules: Studio code (app/src/studio, src/studio)
      // stays off the Play boot path; the shell reaches it through dynamic
      // import() (defineAsyncComponent in App.vue), and `npm run check:bundle`
      // fails a build that puts it there. Type-only imports are erased at
      // build time and exempt. Helpers Play shares with the Studios live in
      // neutral modules (src/view, src/runtime, src/agent, app/src/world). The
      // Studio callers in the lazy authoring stack use the same allowlist as
      // the emitted bundle check.
      name: "studio-reached-dynamically-only",
      comment:
        "Editor code loads when an editor opens. Use import(), or move the helper out of studio/.",
      severity: "error",
      from: {
        pathNot: [
          "^(?:app/src/studio/|src/studio/|test/|app/test/|app/e2e/|app/production/|evals/|games/|scripts/)",
          STUDIO_AUTHORING_MODULES.source,
        ],
      },
      to: {
        path: STUDIO_MODULES.map((pattern) => pattern.source),
        dependencyTypesNot: ["dynamic-import", "type-only"],
      },
    },
  ],
  options: {
    // Generated builds and traces can disappear during a browser run.
    exclude: "^app/(?:dist|test-results)/",
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      extensions: [".ts", ".js", ".mjs", ".cjs", ".vue", ".json"],
    },
  },
};
