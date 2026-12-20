import type { Task } from "@moonlighter/agents";
import { orderMilestones, type BuildPlan, type Milestone } from "./plan.ts";

export const BUILD_RULES = `Rules:
- Build only what this milestone asks for, on top of the work already in the project.
- New files and folders are allowed under the project root. Do not touch anything outside the project.
- Do not touch .env files, secrets, CI config or lockfiles you were not asked to change.
- Do not silence a rule with NOSONAR or a disable comment, and do not skip or delete tests.
- Do not commit, push or create branches. Leave your changes in the working tree.`;

const MILESTONE_TOKENS = 250_000;
const BASE_VALUE = 100;
const DEPTH_PENALTY = 5;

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
    const task: Task = {
      id: milestoneTaskId(milestone),
      kind: "build-milestone",
      title: milestone.title,
      risk: "medium",
      path: ".",
      value: Math.max(1, BASE_VALUE - DEPTH_PENALTY * depth),
      estimatedTokens: MILESTONE_TOKENS,
      prompt: buildPrompt(plan, milestone),
      dependsOn: milestone.dependsOn.map((dependency) => `m-${dependency.toLowerCase()}`),
      checks,
    };
    if (previous) task.stackOn = milestoneTaskId(previous);
    tasks.push(task);
  });
  return tasks;
}
