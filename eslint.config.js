// ESLint flat config. Encodes the AGENTS.md rules that a stock rule can
// express; the ast-grep layer (.ast-grep/, `npm run lint:ast`) covers the
// structural rest, and `npm run check` runs both.
import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import vue from "eslint-plugin-vue";
import globals from "globals";
import tseslint from "typescript-eslint";
import vueParser from "vue-eslint-parser";

/** TypeScript-only runtime syntax that Node strip-types mode rejects. */
const stripTypesSafeSyntax = [
  {
    selector: "TSEnumDeclaration",
    message: "No enums: use a string-literal union or a const object (AGENTS.md).",
  },
  {
    selector: "TSParameterProperty",
    message:
      "No constructor parameter properties: declare the field and assign it in the body (AGENTS.md).",
  },
  {
    selector: "TSModuleDeclaration",
    message: "No namespaces (AGENTS.md).",
  },
];

/** A URL's pathname keeps a space as %20 and, on Windows, a slash before the drive letter. */
const filePathSyntax = {
  selector:
    "MemberExpression[property.name='pathname'] > NewExpression.object[callee.name='URL'] > MemberExpression.arguments[object.type='MetaProperty'][property.name='url']",
  message: "Use fileURLToPath(new URL(…, import.meta.url)); .pathname breaks in some folders.",
};

export default defineConfig([
  globalIgnores([
    "**/node_modules/",
    "**/dist/",
    "app/test-results/",
    "app/playwright-report/",
    ".captures/",
    ".local/",
    // Verified byte-for-byte mirror of .claude/skills/ (`npm run skills:check`).
    ".agents/skills/",
    // Stryker mutation sandboxes and reports are generated output, not source.
    ".stryker-tmp/",
    "reports/",
    "games/*/",
    "!games/adventure-department/",
    "evals/node_modules/",
  ]),

  js.configs.recommended,
  ...tseslint.configs.recommended,

  { name: "monotio_agi/file-paths", rules: { "no-restricted-syntax": ["error", filePathSyntax] } },

  {
    name: "monotio_agi/typescript",
    files: [
      "src/**/*.ts",
      "games/adventure-department/**/*.ts",
      "test/**/*.ts",
      "app/src/**/*.ts",
      "app/e2e/**/*.ts",
      "app/production/**/*.ts",
      "app/test/**/*.ts",
      "scripts/**/*.ts",
      "evals/**/*.ts",
    ],
    rules: {
      "no-restricted-syntax": ["error", ...stripTypesSafeSyntax, filePathSyntax],
      // Explicit .ts specifiers are the convention (allowImportingTsExtensions).
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      // `import { type X }` keeps an empty runtime import of its module, a
      // real edge for the import-cycle and boot-path rules; `import type` is erased.
      "@typescript-eslint/no-import-type-side-effects": "error",
      "@typescript-eslint/no-non-null-assertion": "off",
      // Sanctioned at provider SDK boundaries; warn so it stays visible.
      "@typescript-eslint/no-explicit-any": "warn",
      "prefer-const": ["error", { destructuring: "all" }],
      eqeqeq: ["error", "always", { null: "ignore" }],
    },
  },

  {
    // A browser check without `await` tests nothing. The rule reads types, which makes
    // linting slower, so it covers only the specs.
    name: "monotio_agi/browser-specs",
    files: ["app/e2e/**/*.ts", "app/production/**/*.ts"],
    languageOptions: {
      // No `tsconfigRootDir`: a folder in the settings would void the cache of a copied checkout.
      parserOptions: { projectService: true },
    },
    rules: { "@typescript-eslint/no-floating-promises": "error" },
  },

  {
    // Engine core: zero runtime deps, no platform APIs. Platform access goes
    // through injected adapters.
    name: "monotio_agi/engine-isolation",
    files: ["src/**/*.ts"],
    languageOptions: { globals: {} },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!\\.{1,2}/)",
              message:
                "src/ has zero package dependencies; use a relative engine import or inject an adapter (AGENTS.md).",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        ...[
          "window",
          "document",
          "navigator",
          "localStorage",
          "sessionStorage",
          "indexedDB",
          "fetch",
          "XMLHttpRequest",
          "WebSocket",
          "Worker",
          "AudioContext",
          "requestAnimationFrame",
          "process",
          "Buffer",
          "require",
          "__dirname",
          "__filename",
        ].map((name) => ({
          name,
          message: `'${name}' is a platform global; src/ core must not touch it directly (AGENTS.md).`,
        })),
      ],
    },
  },

  {
    name: "monotio_agi/node-tests-and-scripts",
    files: [
      "test/**/*.ts",
      "scripts/**/*.ts",
      "scripts/**/*.mjs",
      ".claude/skills/**/*.mjs",
      "app/e2e/**/*.ts",
      "app/test/**/*.ts",
      "app/vite.config.ts",
      "app/playwright.config.ts",
    ],
    languageOptions: { globals: { ...globals.node } },
  },

  {
    // The manual proof runs (run by hand, never by the suite): Node scripts
    // that also carry browser-context callbacks for page.evaluate.
    name: "monotio_agi/manual-proof-runs",
    files: ["app/e2e/manual/**/*.mjs"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },

  {
    name: "monotio_agi/browser-app",
    files: ["app/src/**/*.ts", "app/src/**/*.vue"],
    languageOptions: { globals: { ...globals.browser, ...globals.worker } },
  },

  {
    // Ambient declaration files: `declare global` is the only way to type the
    // window hooks the engine publishes, and it is a TSModuleDeclaration.
    // Scoped to app/src/types/ so the no-namespaces rule still holds elsewhere.
    name: "monotio_agi/ambient-declarations",
    files: ["app/src/types/*.d.ts"],
    rules: {
      "no-restricted-syntax": "off",
    },
  },

  ...vue.configs["flat/recommended"],
  {
    name: "monotio_agi/vue-sfc",
    files: ["app/src/**/*.vue"],
    languageOptions: {
      parser: vueParser,
      parserOptions: {
        parser: tseslint.parser,
        extraFileExtensions: [".vue"],
        sourceType: "module",
      },
    },
    rules: {
      "no-restricted-syntax": ["error", ...stripTypesSafeSyntax, filePathSyntax],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { fixStyle: "inline-type-imports", disallowTypeAnnotations: false },
      ],
      "@typescript-eslint/no-import-type-side-effects": "error",
      "prefer-const": ["error", { destructuring: "all" }],
      eqeqeq: ["error", "always", { null: "ignore" }],
      // Formatting is Prettier's job.
      "vue/max-attributes-per-line": "off",
      "vue/singleline-html-element-content-newline": "off",
      "vue/multiline-html-element-content-newline": "off",
      "vue/html-self-closing": "off",
      "vue/html-indent": "off",
      "vue/html-closing-bracket-newline": "off",
      "vue/first-attribute-linebreak": "off",
      "vue/attributes-order": "off",
    },
  },

  {
    // Vue 3.5 idioms: one script-setup style with type-based macros, and the
    // rules that catch silent reactivity loss. The vue-* ast-grep rules cover
    // what these cannot express (withDefaults, ref<T | null>(null),
    // useTemplateRef generics).
    name: "monotio_agi/strict-vue",
    files: ["app/src/**/*.vue"],
    rules: {
      "vue/block-lang": ["error", { script: { lang: "ts" } }],
      "vue/define-macros-order": [
        "error",
        {
          order: ["defineProps", "defineEmits", "defineModel", "defineSlots"],
          defineExposeLast: true,
        },
      ],
      "vue/define-props-declaration": ["error", "type-based"],
      "vue/define-emits-declaration": ["error", "type-based"],
      "vue/enforce-style-attribute": ["error", { allow: ["scoped"] }],
      "vue/no-undef-components": "error",
      "vue/no-undef-properties": "error",
      "vue/no-unused-refs": "error",
      "vue/no-useless-v-bind": "error",
      "vue/prefer-true-attribute-shorthand": "error",
      "vue/prefer-separate-static-class": "error",
      "vue/component-api-style": ["error", ["script-setup"]],
      "vue/no-ref-object-reactivity-loss": "error",
      "vue/require-typed-ref": "error",
      "vue/prefer-use-template-ref": "error",
      "vue/no-required-prop-with-default": "error",
      "vue/valid-define-options": "error",
    },
  },

  {
    name: "monotio_agi/evals-and-config",
    files: ["evals/**/*.ts", "*.js", "*.mjs"],
    languageOptions: { globals: { ...globals.node } },
  },
]);
