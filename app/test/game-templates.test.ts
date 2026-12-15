import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The browser loads built-in briefs through Vite's `?raw` transform. Serve
// the real files to Node so this test proves the card metadata stays
// synchronous while the markdown itself arrives through the lazy loader.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.endsWith("?raw")) return nextResolve(specifier, context);
    const file = fileURLToPath(new URL(specifier, context.parentURL));
    return { url: `test-raw:${encodeURIComponent(file)}`, shortCircuit: true };
  },
  load(url, context, nextLoad) {
    if (!url.startsWith("test-raw:")) return nextLoad(url, context);
    const file = decodeURIComponent(url.slice("test-raw:".length));
    return {
      format: "module",
      source: `export default ${JSON.stringify(readFileSync(file, "utf8"))};`,
      shortCircuit: true,
    };
  },
});

const { BUILTIN_TEMPLATES, loadTemplateMarkdown } = await import("../src/library/gameTemplates.ts");

test("built-in template cards keep their metadata while markdown loads on demand", async () => {
  assert.deepEqual(
    BUILTIN_TEMPLATES.map((template) => template.id),
    ["knights-trial", "badge-of-millhaven", "mop-jockey", "polyester-nights"],
  );
  assert.deepEqual(
    BUILTIN_TEMPLATES.map((template) => template.title),
    ["Knight's Trial", "Badge of Millhaven", "Mop Jockey", "Polyester Nights"],
  );
  assert.ok(BUILTIN_TEMPLATES.every((template) => template.description));
  assert.ok(BUILTIN_TEMPLATES.every((template) => !("rawMarkdown" in template)));
  const markdown = await loadTemplateMarkdown("knights-trial");
  assert.equal(
    markdown,
    readFileSync(new URL("../../games/knights-trial/SKILL.md", import.meta.url), "utf8"),
  );
});
