/** Refresh the recipes and notes in docs/logic-cookbook.md from the agent's guide; --check verifies them. */
import { readFileSync, writeFileSync } from "node:fs";
import { format } from "prettier";
import { AUTHORING_GUIDE, LOGIC_RECIPES } from "../src/agent/authoringGuide.ts";

const path = new URL("../docs/logic-cookbook.md", import.meta.url);

function wordsIn(code: string): string[] {
  const said = [...code.matchAll(/\bsaid\(([^)]*)\)/g)].map((match) => match[1]!);
  return [...new Set(said.join().match(/[a-z]+/g))];
}

const recipes = LOGIC_RECIPES.map((recipe) => {
  const words = wordsIn(recipe.code).map((word) => `\`${word}\``);
  const setup = [
    ...(recipe.needs ? [`**You need:** ${recipe.needs}`] : []),
    ...(recipe.inEditor ? [`**In the editor:** ${recipe.inEditor}`] : []),
    ...(words.length ? [`**Words:** ${words.join(", ")}.`] : []),
  ];
  return [`### ${recipe.title}`, ...setup, `\`\`\`agi\n${recipe.code}\n\`\`\``, recipe.how].join(
    "\n\n",
  );
});
const notes = Object.values(AUTHORING_GUIDE).map((topic) => `### ${topic.title}\n\n${topic.body}`);

let expected = readFileSync(path, "utf8");
const source = expected;
for (const [name, sections] of Object.entries({ recipes, notes })) {
  const [start, end] = [`<!-- ${name}:start -->`, `<!-- ${name}:end -->`];
  const [begin, finish] = [expected.indexOf(start), expected.indexOf(end)];
  if (begin < 0 || finish < begin) throw new Error(`Missing ${name} markers`);
  expected = [expected.slice(0, begin) + start, ...sections, expected.slice(finish)].join("\n\n");
}
expected = await format(expected, { parser: "markdown", printWidth: 100 });
if (process.argv.includes("--check")) {
  if (source !== expected) {
    console.error(
      "LOGIC cookbook is out of date: run node --experimental-strip-types scripts/generate-logic-cookbook.ts",
    );
    process.exitCode = 1;
  }
} else writeFileSync(path, expected);
