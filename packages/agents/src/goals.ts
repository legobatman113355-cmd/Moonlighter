import { existsSync, readFileSync } from "node:fs";
import { forecast } from "@moonlighter/budget";
import { parse } from "yaml";
import { TEST_FILE, type Task } from "./planner.ts";
import type { FileCoverage, SonarIssue } from "./sonar.ts";

export type Goal =
  | { kind: "coverage"; title: string; path: string; target: number }
  | { kind: "issues"; title: string; severities: string[]; maxOpen: number };

export interface GoalStatus {
  goal: Goal;
  met: boolean;
  detail: string;
}

/** Linear-time: a regex like /[/\\]+$/ backtracks badly on long runs of slashes. */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end--;
  return value.slice(0, end);
}

export function parseGoals(text: string): Goal[] {
  const raw = (parse(text) ?? {}) as Record<string, any>;
  if (raw.goals === undefined || raw.goals === null) return [];
  if (!Array.isArray(raw.goals)) throw new Error(`"goals" must be a list`);
  return raw.goals.map((entry: any, index: number): Goal => {
    const title = typeof entry?.title === "string" ? entry.title.trim() : "";
    const name = title ? `goal ${index + 1} ("${title}")` : `goal ${index + 1}`;
    if (!title) throw new Error(`${name}: "title" is required`);
    if (entry.kind === "coverage") {
      const path = typeof entry.path === "string" ? trimTrailingSlashes(entry.path.trim()) : "";
      if (!path) throw new Error(`${name}: "path" is required`);
      if (/^([/\\]|[a-zA-Z]:)/.test(path)) throw new Error(`${name}: "path" must be relative to the repo`);
      if (path.split(/[/\\]/).includes("..")) throw new Error(`${name}: "path" must not contain ".."`);
      const target = entry.target;
      if (typeof target !== "number" || !(target >= 1 && target <= 100)) {
        throw new Error(`${name}: "target" must be a number from 1 to 100`);
      }
      return { kind: "coverage", title, path, target };
    }
    if (entry.kind === "issues") {
      const list = entry.severities;
      if (!Array.isArray(list) || list.length === 0 || list.some((s) => typeof s !== "string" || s.trim() === "")) {
        throw new Error(`${name}: "severities" must be a non-empty list`);
      }
      if (!Number.isInteger(entry.max_open) || entry.max_open < 0) {
        throw new Error(`${name}: "max_open" must be a non-negative integer`);
      }
      return { kind: "issues", title, severities: list.map((s: string) => s.trim().toUpperCase()), maxOpen: entry.max_open };
    }
    throw new Error(`${name}: unknown kind "${entry.kind}" (use coverage or issues)`);
  });
}

/** No file means no goals; a file that exists but is invalid is an error. */
export function loadGoals(file: string | null): Goal[] {
  if (file === null || !existsSync(file)) return [];
  try {
    return parseGoals(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`);
  }
}

/** True when `path` is the goal's path or lies under it. */
export function isUnder(path: string, goalPath: string): boolean {
  return path === goalPath || path.startsWith(`${goalPath}/`);
}

export function evaluateGoals(goals: Goal[], issues: SonarIssue[], coverage: FileCoverage[]): GoalStatus[] {
  return goals.map((goal): GoalStatus => {
    if (goal.kind === "issues") {
      const open = issues.filter((i) => goal.severities.includes(i.severity.toUpperCase())).length;
      return { goal, met: open <= goal.maxOpen, detail: `${open} open (max ${goal.maxOpen})` };
    }
    const files = coverage.filter((f) => isUnder(f.path, goal.path) && !TEST_FILE.test(f.path));
    if (files.length === 0) return { goal, met: false, detail: `no coverage data for ${goal.path}` };
    const below = files.filter((f) => f.coverage < goal.target);
    if (below.length === 0) return { goal, met: true, detail: `all ${files.length} files at ${goal.target}% or more` };
    const lowest = below.reduce((a, b) => (b.coverage < a.coverage ? b : a), below[0]!);
    return {
      goal,
      met: false,
      detail: `${below.length} of ${files.length} files below ${goal.target}%, lowest ${lowest.path} (${lowest.coverage}%)`,
    };
  });
}

/** Plain-text summary for `moonlighter goals`: each goal, the tasks that serve it, and whether they fit the budget. */
export function describeGoals(statuses: GoalStatus[], tasks: Task[], budgetTokens: number): string {
  if (statuses.length === 0) return "No goals configured.";
  const lines: string[] = [];
  for (const { goal, met, detail } of statuses) {
    lines.push(`[${met ? "x" : " "}] ${goal.title}: ${detail}`);
    for (const t of tasks.filter((task) => task.goal === goal.title)) {
      lines.push(`      ${t.id}  ~${t.estimatedTokens.toLocaleString("en-US")} tokens  ${t.title}`);
    }
  }
  const serving = tasks.filter((t) => t.goal !== undefined);
  if (serving.length === 0) {
    lines.push("", "No planned task serves an unmet goal.");
    return lines.join("\n");
  }
  const total = serving.reduce((sum, t) => sum + t.estimatedTokens, 0);
  const { topUpNeeded } = forecast(serving, budgetTokens);
  const verdict = topUpNeeded === 0 ? "fits in budget" : `needs ${topUpNeeded.toLocaleString("en-US")} more tokens`;
  lines.push("", `${serving.length} task(s) serve unmet goals (~${total.toLocaleString("en-US")} tokens): ${verdict}`);
  return lines.join("\n");
}
