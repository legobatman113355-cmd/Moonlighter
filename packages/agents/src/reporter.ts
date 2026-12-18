import type { Violation } from "@moonlighter/policy";
import type { GateResult } from "./gate.ts";
import type { Task } from "./planner.ts";

export type Outcome =
  | { status: "done"; branch: string; sha: string; files: string[]; gate: GateResult }
  | { status: "blocked"; violations: Violation[] }
  | { status: "needs_you"; reason: string }
  | { status: "tripwire"; violations: Violation[] };

export interface TaskReport {
  task: Task;
  outcome: Outcome | null;
  tokens: number;
  tokensEstimated: boolean;
}

export interface GoalReport {
  title: string;
  met: boolean;
  detail: string;
  /** How many tasks of this night serve the goal. */
  planned: number;
}

/** A message the user sent from the phone during the night. */
export interface MessageReport {
  at: string;
  kind: "instruction" | "goal";
  text: string;
}

export interface NightReport {
  id: string;
  startedAt: string;
  status: string;
  /** The effective budget: the original plus any top-ups. */
  budgetTokens: number;
  /** Tokens added by approved top-ups; absent when there were none. */
  toppedUpTokens?: number;
  tasks: TaskReport[];
  dropped: Task[];
  goals?: GoalReport[];
  /** Instructions and goals sent from the phone; absent when there were none. */
  messages?: MessageReport[];
  events: { at: string; kind: string; detail: string }[];
}

export function renderReport(night: NightReport): string {
  const lines = [`# Moonlighter morning report: ${night.startedAt.slice(0, 10)}`, ""];
  const tokens = night.tasks.reduce((sum, t) => sum + t.tokens, 0);
  const estimated = night.tasks.some((t) => t.tokensEstimated) ? " (partly estimated)" : "";
  lines.push(`Night \`${night.id}\`, ${night.status}. Tokens: ${fmt(tokens)} of ${fmt(night.budgetTokens)}${estimated}.`);
  if (night.toppedUpTokens) {
    const original = night.budgetTokens - night.toppedUpTokens;
    lines.push(`Budget: ${fmt(night.budgetTokens)} tokens (original ${fmt(original)} + ${fmt(night.toppedUpTokens)} topped up)`);
  }
  lines.push("");

  if (night.goals?.length) {
    lines.push(
      "## Goals",
      "",
      ...night.goals.map((g) => `- [${g.met ? "x" : " "}] ${g.title} — ${g.detail}${g.planned > 0 ? ` (planned: ${g.planned} task${g.planned === 1 ? "" : "s"})` : ""}`),
      "",
    );
  }

  const section = (title: string, items: string[]) => {
    lines.push(`## ${title}`, "", ...(items.length ? items : ["Nothing."]), "");
  };
  const done: string[] = [];
  const blocked: string[] = [];
  const needs: string[] = [];
  for (const { task, outcome, tokens: spent } of night.tasks) {
    if (outcome?.status === "done") {
      const entry = [
        `- **${task.title}**`,
        `  - Files: ${outcome.files.map((f) => `\`${f}\``).join(", ")}`,
        `  - Local tests: passed. SonarQube gate: ${describeGate(outcome.gate)}`,
        `  - Commit \`${outcome.sha.slice(0, 10)}\` on \`${outcome.branch}\`, ${fmt(spent)} tokens`,
        `  - Undo: \`npm run moonlighter -- undo ${task.id}\``,
      ].join("\n");
      if (outcome.gate.status === "failed" || outcome.gate.status === "timed_out") needs.push(entry);
      else done.push(entry);
    } else if (outcome?.status === "blocked" || outcome?.status === "tripwire") {
      blocked.push(`- **${task.title}**\n${outcome.violations.map((v) => `  - \`${v.rule}\`: ${v.detail}`).join("\n")}`);
    } else if (outcome?.status === "needs_you") {
      needs.push(`- **${task.title}**\n  - ${outcome.reason.split("\n").join("\n    ")}`);
    }
  }
  for (const task of night.dropped) needs.push(`- **${task.title}**\n  - Not started: it did not fit in the token budget.`);

  section("Done by itself", done);
  section("Blocked by a guardrail", blocked);
  section("Needs you", needs);
  section(
    "What went wrong",
    night.events.map((e) => `- ${e.at} \`${e.kind}\` ${e.detail}`),
  );
  if (night.messages?.length) {
    lines.push(
      "## Messages from you",
      "",
      ...night.messages.map((m) => `- ${m.at} (${m.kind}): ${m.text.split("\n").join("\n  ")}`),
      "",
      "Moonlighter saved these but does not act on them automatically yet.",
      "",
    );
  }
  return lines.join("\n");
}

function describeGate(gate: GateResult): string {
  if (gate.status === "not_run") return `not run (${gate.reason}).`;
  const words = { passed: "passed", failed: "**failed**", timed_out: "**no result in time**" };
  return `${words[gate.status]} ([PR #${gate.pr}](${gate.url})).`;
}

const fmt = (n: number) => n.toLocaleString("en-US");
