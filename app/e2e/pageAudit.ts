import { AxeBuilder } from "@axe-core/playwright";
import type { Page } from "@playwright/test";

/** A page has one main area, which the WCAG tags leave out. */
const MAIN_AREA = [
  "landmark-one-main",
  "landmark-no-duplicate-main",
  "landmark-main-is-top-level",
] as const;

/** One line for each accessibility problem on the whole page, as "rule: element". */
export async function pageAudit(page: Page): Promise<string[]> {
  const { violations } = await new AxeBuilder({ page })
    .options({ rules: Object.fromEntries(MAIN_AREA.map((rule) => [rule, { enabled: true }])) })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  return violations.flatMap(({ id, nodes }) =>
    nodes.map((node) => `${id}: ${node.target.join(" ")}`),
  );
}
