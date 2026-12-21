import type { Budgeted } from "@moonlighter/budget";
import { evaluateGoals, isUnder, type Goal } from "./goals.ts";
import type { FileCoverage, SonarIssue } from "./sonar.ts";

export interface Task extends Budgeted {
  kind: "sonar-fix" | "add-tests" | "custom" | "build-milestone";
  title: string;
  risk: "low" | "medium";
  path: string;
  /** What the Worker is told to do. */
  prompt: string;
  /** Severities of the issues a sonar-fix task covers. */
  severities?: string[];
  /** Title of the unmet goal this task serves; its value is boosted. */
  goal?: string;
  /** Id of the task whose result this task builds on; it starts from that task's commit. */
  stackOn?: string;
  /** Ids of tasks that must be done before this one runs. */
  dependsOn?: string[];
  /** Extra shell commands the verifier runs in the worktree after the tests; all must exit 0. */
  checks?: string[];
  /** Most tokens this task may spend. A task that goes over ends as "needs you". No cap when unset. */
  capTokens?: number;
}

/** Test and spec files are never planned for coverage. */
export const TEST_FILE = /(^|[/.])(test|spec)s?([/.]|$)/i;

const GOAL_BOOST = 3;

const SEVERITY_VALUE: Record<string, number> = { BLOCKER: 10, CRITICAL: 8, MAJOR: 5, MINOR: 3, INFO: 1 };

/** Vulnerabilities and security hotspots want a human's eyes, so they are never auto-fixed. */
const SAFE_TYPES = new Set(["CODE_SMELL", "BUG"]);

const RULES = `Rules:
- Make the smallest change that does the job. Do not refactor anything else.
- Only edit source and test files. Do not touch CI config, lockfiles, .env files or migrations.
- Do not silence a rule with NOSONAR or a disable comment, and do not skip or delete tests.
- Do not commit, push or create branches. Leave your changes in the working tree.`;

export function planTasks(issues: SonarIssue[], coverage: FileCoverage[], maxTasks: number, goals: Goal[] = []): Task[] {
  const unmet = evaluateGoals(goals, issues, coverage)
    .filter((s) => !s.met)
    .map((s) => s.goal);
  const coverageGoals = unmet.filter((g) => g.kind === "coverage");
  const byFile = new Map<string, SonarIssue[]>();
  for (const issue of issues) {
    if (!SAFE_TYPES.has(issue.type)) continue;
    byFile.set(issue.path, [...(byFile.get(issue.path) ?? []), issue]);
  }

  const tasks: Task[] = [];
  for (const [path, found] of byFile) {
    const batch = found.sort((a, b) => a.key.localeCompare(b.key)).slice(0, 5);
    tasks.push({
      id: `fix-${slug(path)}`,
      kind: "sonar-fix",
      title: `Fix ${batch.length} SonarQube issue${batch.length === 1 ? "" : "s"} in ${path}`,
      risk: batch.some((i) => i.type === "BUG") ? "medium" : "low",
      path,
      severities: [...new Set(batch.map((i) => i.severity))],
      value: batch.reduce((sum, i) => sum + (SEVERITY_VALUE[i.severity] ?? 3), 0),
      estimatedTokens: 40_000 + 15_000 * batch.length,
      prompt: `Fix these SonarQube issues in ${path}:\n${batch
        .map((i) => `- ${i.rule}${i.line ? ` (line ${i.line})` : ""}: ${i.message}`)
        .join("\n")}\n\n${RULES}`,
    });
  }

  for (const file of coverage) {
    if (TEST_FILE.test(file.path)) continue;
    const inGoalPath = coverageGoals.filter((g) => isUnder(file.path, g.path));
    const forGoal = inGoalPath.some((g) => file.coverage < g.target);
    // Under an unmet coverage goal only the goal's target matters, not the default threshold or line floor.
    if (inGoalPath.length > 0 ? !forGoal : file.coverage >= 70 || file.uncoveredLines < 10) continue;
    tasks.push({
      id: `test-${slug(file.path)}`,
      kind: "add-tests",
      title: `Add tests for ${file.path} (${file.coverage}% covered)`,
      risk: "low",
      path: file.path,
      value: Math.max(forGoal ? 1 : 0, Math.min(12, Math.ceil(file.uncoveredLines / 15))),
      estimatedTokens: 80_000 + 400 * file.uncoveredLines,
      prompt: `Add tests for the most important uncovered behaviour in ${file.path}. It has ${file.coverage}% coverage and ${file.uncoveredLines} uncovered lines. Follow the conventions of the existing tests. Do not change the file under test.\n\n${RULES}`,
    });
  }

  for (const task of tasks) {
    const goal = unmet.find((g) => serves(g, task));
    if (!goal) continue;
    task.value *= GOAL_BOOST;
    task.goal = goal.title;
  }

  return tasks.sort((a, b) => b.value - a.value || a.id.localeCompare(b.id)).slice(0, maxTasks);
}

function serves(goal: Goal, task: Task): boolean {
  // A custom (prompt) task serves no goal.
  if (task.kind === "custom") return false;
  if (goal.kind === "coverage") return task.kind === "add-tests" && isUnder(task.path, goal.path);
  return task.kind === "sonar-fix" && (task.severities ?? []).some((s) => goal.severities.includes(s.toUpperCase()));
}

function slug(path: string): string {
  const dashed = path.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === "-") start++;
  while (end > start && dashed[end - 1] === "-") end--;
  return dashed.slice(start, end).slice(-60);
}
