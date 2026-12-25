/**
 * Which stored results still describe today's Agent. Offline and free.
 *
 *   npm --prefix evals run status [-- <results-dir>...]
 *
 * Reads every report under the given folders, by default the committed
 * benchmarks and the local results, and compares the prompt and tools each one
 * measured with what the app sends now (lib/agent-snapshot.ts). A result whose
 * Agent has changed is history: run it again before quoting it.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_PARTS, snapshotAgent, type MeasuredAgent } from "./lib/agent-snapshot.ts";

interface Report extends Pick<MeasuredAgent, "provider" | "model"> {
  readonly agents?: readonly MeasuredAgent[];
  /** What 1.0.0's Genesis reports have in place of `agents`. */
  readonly promptSectionSha256?: MeasuredAgent["sha256"];
}

function measuredAgents(report: Report): readonly MeasuredAgent[] {
  if (report.agents) return report.agents;
  const { provider, model, promptSectionSha256: sha256 } = report;
  return sha256 ? [{ surface: "genesis", provider, model, sha256 }] : [];
}

/** One line per folder and Agent, with the parts that changed since. */
export async function resultsStatus(roots: readonly string[]): Promise<string[]> {
  const groups = new Map<string, { dir: string; agent: MeasuredAgent; reports: number }>();
  for (const root of roots.filter(existsSync))
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
      if (!/(^|[/.\\])report\.json$/.test(file)) continue;
      const path = join(root, file);
      for (const agent of measuredAgents(JSON.parse(readFileSync(path, "utf8")) as Report)) {
        const key = JSON.stringify([dirname(path), agent]);
        const group = groups.get(key) ?? { dir: dirname(path), agent, reports: 0 };
        group.reports++;
        groups.set(key, group);
      }
    }
  const lines: string[] = [];
  for (const { dir, agent, reports } of groups.values()) {
    const { surface, provider, model, sha256 } = agent;
    const now = (await snapshotAgent(surface, provider, model)).agent.sha256;
    const changed = AGENT_PARTS.filter((part) => sha256[part] && sha256[part] !== now[part]);
    lines.push(
      `${relative(process.cwd(), dir)}: ${reports} ${surface} with ${model}: ` +
        (changed.length ? `out of date, changed since: ${changed.join(", ")}` : "up to date"),
    );
  }
  return lines;
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  const asked = process.argv.slice(2).map((dir) => resolve(dir));
  const roots = asked.length
    ? asked
    : ["benchmarks", "results"].map((dir) => join(import.meta.dirname, dir));
  for (const line of await resultsStatus(roots)) console.log(line);
}
