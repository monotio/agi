import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function releasedTemplateSource(
  fixtureVersion: string,
  resource: "BASE_TEMPLATE_LOGIC0_SOURCE" | "BASE_TEMPLATE_DEATH_LOGIC_SOURCE",
): string {
  const file = readFileSync(
    new URL(`./fixtures/released-templates/v${fixtureVersion}.ts.txt`, import.meta.url),
    "utf8",
  );
  const literal = file.split(`export const ${resource} = `)[1]!.split("`;\n")[0]! + "`";
  return runInNewContext(literal) as string;
}

/** Tags 1.2.0–1.2.4 share the retained v1.2.0 file. Retained verbatim git-tag files; never derive these from the current template. */
export const releasedTemplates = [
  "1.0.0",
  "1.1.0",
  "1.2.0",
  "1.2.1",
  "1.2.2",
  "1.2.3",
  "1.2.4",
].map((version) => ({
  version,
  source: releasedTemplateSource(
    ["1.0.0", "1.1.0"].includes(version) ? version : "1.2.0",
    "BASE_TEMPLATE_LOGIC0_SOURCE",
  ),
}));

export const releasedDeathLogic = releasedTemplateSource(
  "1.2.0",
  "BASE_TEMPLATE_DEATH_LOGIC_SOURCE",
);

/** Released 1.2.4 source with only its boot flag customized; retained as authored bytes. */
export const customizedLegacyBoot = readFileSync(
  new URL("./fixtures/released-templates/f199.logic", import.meta.url),
  "utf8",
);
