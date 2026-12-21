import type { Task } from "@moonlighter/agents";
import { orderMilestones, type BuildPlan, type Milestone } from "./plan.ts";

export const BUILD_RULES = `Rules:
- Build only what this milestone asks for, on top of the work already in the project.
- New files and folders are allowed under the project root. Do not touch anything outside the project.
- Do not touch .env files, secrets, CI config or lockfiles you were not asked to change.
- Do not silence a rule with NOSONAR or a disable comment, and do not skip or delete tests.
- Do not commit, push or create branches. Leave your changes in the working tree.`;

const BASE_TOKENS = 100_000;
const TOKENS_PER_ACCEPTANCE_LINE = 40_000;
const TOKENS_PER_TEXT_CHAR = 40;
const MIN_TOKENS = 150_000;
const MAX_TOKENS = 800_000;
const ROUND_TO = 1000;
/** A milestone may spend at most this many times its estimate before it ends as "Needs you". */
export const BUDGET_CAP_FACTOR = 2;
const BASE_VALUE = 100;
const DEPTH_PENALTY = 5;

/**
 * Estimated tokens for one milestone, from its size in the plan:
 *
 *   estimate = clamp(100,000 + 40,000 * A + 40 * C, 150,000, 800,000), rounded up to the next 1,000
 *
 * where A is the number of acceptance lines and C is the number of characters in the milestone's title, body
 * and acceptance lines. The hard cap of a milestone is twice its estimate (`milestoneCap`).
 */
export function estimateMilestoneTokens(milestone: Pick<Milestone, "title" | "body" | "acceptance">): number {
  const chars = milestone.title.length + milestone.body.length + milestone.acceptance.reduce((sum, line) => sum + line.length, 0);
  const raw = BASE_TOKENS + TOKENS_PER_ACCEPTANCE_LINE * milestone.acceptance.length + TOKENS_PER_TEXT_CHAR * chars;
  const clamped = Math.min(MAX_TOKENS, Math.max(MIN_TOKENS, raw));
  return Math.ceil(clamped / ROUND_TO) * ROUND_TO;
}

/** The most tokens a milestone may spend: twice its estimate. */
export function milestoneCap(estimate: number): number {
  return estimate * BUDGET_CAP_FACTOR;
}

/** The id of the task that builds this milestone. */
export function milestoneTaskId(milestone: Pick<Milestone, "id">): string {
  return `m-${milestone.id.toLowerCase()}`;
}

/** The command inside the first pair of backticks, or undefined when the line has none. */
function backtickedCommand(line: string): string | undefined {
  const open = line.indexOf("`");
  if (open < 0) return undefined;
  const close = line.indexOf("`", open + 1);
  if (close < 0) return undefined;
  const command = line.slice(open + 1, close).trim();
  return command === "" ? undefined : command;
}

function listLines(lines: string[]): string {
  return lines.map((line) => `- ${line}`).join("\n");
}

function buildPrompt(plan: BuildPlan, milestone: Milestone): string {
  const stack = Object.entries(plan.stack).map(([area, choice]) => `${area}: ${choice}`);
  return [
    `Build milestone ${milestone.id} of the project "${plan.name}".`,
    `Stack:\n${listLines(stack)}`,
    `Schema:\n${plan.schema}`,
    `Milestone ${milestone.id}: ${milestone.title}\n${milestone.body}`,
    `Acceptance:\n${listLines(milestone.acceptance)}`,
    BUILD_RULES,
  ].join("\n\n");
}

/** One build task per milestone, in dependency order, each stacked on the one before it. */
export function milestoneTasks(plan: BuildPlan): Task[] {
  const ordered = orderMilestones(plan);
  const depths = new Map<string, number>();
  const tasks: Task[] = [];
  ordered.forEach((milestone, index) => {
    let depth = 0;
    for (const dependency of milestone.dependsOn) {
      depth = Math.max(depth, (depths.get(dependency) ?? 0) + 1);
    }
    depths.set(milestone.id, depth);
    const previous = ordered[index - 1];
    const checks = milestone.acceptance
      .map(backtickedCommand)
      .filter((command): command is string => command !== undefined);
    const estimate = estimateMilestoneTokens(milestone);
    const task: Task = {
      id: milestoneTaskId(milestone),
      kind: "build-milestone",
      title: milestone.title,
      risk: "medium",
      path: ".",
      value: Math.max(1, BASE_VALUE - DEPTH_PENALTY * depth),
      estimatedTokens: estimate,
      capTokens: milestoneCap(estimate),
      prompt: buildPrompt(plan, milestone),
      dependsOn: milestone.dependsOn.map((dependency) => `m-${dependency.toLowerCase()}`),
      checks,
    };
    if (previous) task.stackOn = milestoneTaskId(previous);
    tasks.push(task);
  });
  return tasks;
}
