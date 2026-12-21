import { redact } from "@moonlighter/deploy";
import type { DeployResult, StageOutcome } from "./stages.ts";

export interface MilestoneReport {
  id: string;
  title: string;
  status: "done" | "needs_you" | "skipped";
  dependsOn: string[];
  branch?: string;
  commit?: string;
  tokens: number;
  retries: number;
  acceptance: { line: string; ok: boolean }[];
  /** Why it failed or was skipped. */
  reason?: string;
}

export interface ReportEvent {
  at: string;
  kind: string;
  message: string;
}

export interface GuardrailHit {
  rule: string;
  file: string;
  at?: string;
}

export interface BuildReportInput {
  planName: string;
  nightId: string;
  milestones: MilestoneReport[];
  deploy: DeployResult;
  /** The commit the deployed services were built from. */
  deployedCommit?: string;
  /** Provider waits, repair rounds, rollbacks and guardrail hits. */
  events: ReportEvent[];
  guardrails: GuardrailHit[];
  /** Plan changes made during the night. */
  changes: string[];
  tokens: { used: number; budget: number };
  /** Values that must never appear in the report. */
  secrets: string[];
  /** False when the Sonar gate did not run (publish is off). Unset means unknown and says nothing. */
  sonarGateRun?: boolean;
}

interface Blocker {
  title: string;
  reason: string;
  action: string;
  weight: number;
  order: number;
}

const STAGE_ORDER: readonly string[] = ["supabase", "render", "vercel", "smoke"];
const STAGE_LABELS: Record<string, string> = {
  supabase: "Database (Supabase)",
  render: "Backend (Render)",
  vercel: "Frontend (Vercel)",
};
const STAGE_WEIGHT = 1000;

function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

function bulletsOrNone(lines: string[]): string[] {
  return lines.length > 0 ? lines : ["None."];
}

function dependantCounts(milestones: MilestoneReport[]): Map<string, number> {
  const children = new Map<string, string[]>();
  for (const milestone of milestones) {
    for (const parent of milestone.dependsOn) children.set(parent, [...(children.get(parent) ?? []), milestone.id]);
  }
  const totals = new Map<string, number>();
  for (const milestone of milestones) {
    const seen = new Set<string>();
    const queue = [...(children.get(milestone.id) ?? [])];
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...(children.get(next) ?? []));
    }
    totals.set(milestone.id, seen.size);
  }
  return totals;
}

/** What to do about a milestone that needs you. Parked and over-budget milestones have their own advice. */
function failureAction(milestone: MilestoneReport): string {
  const reason = milestone.reason ?? "";
  if (reason.startsWith("parked:")) {
    return "Check the provider status, then run the milestone again. Milestones that depend on it were not built.";
  }
  if (reason.startsWith("over budget:")) {
    return "Split the milestone into smaller ones or raise the budget, then run it again. Its work was not kept.";
  }
  return `Look at ${milestone.branch ?? "the milestone branch"}, fix the failure, then run the milestone again.`;
}

function milestoneBlockers(milestones: MilestoneReport[]): Blocker[] {
  const dependants = dependantCounts(milestones);
  const blockers: Blocker[] = [];
  for (const [order, milestone] of milestones.entries()) {
    if (milestone.status === "done") continue;
    const failed = milestone.status === "needs_you";
    const failedAcceptance = milestone.acceptance.filter((item) => !item.ok).map((item) => item.line);
    const fallback = failedAcceptance.length > 0 ? `acceptance not met: ${failedAcceptance.join("; ")}` : "no reason recorded";
    const waiting = milestone.dependsOn.filter((id) => milestones.some((m) => m.id === id && m.status !== "done"));
    const skipReason = `skipped because ${waiting.length > 0 ? waiting.join(", ") : "an earlier milestone"} did not finish`;
    blockers.push({
      title: `${milestone.id} ${milestone.title}`,
      reason: milestone.reason ?? (failed ? fallback : skipReason),
      action: failed
        ? failureAction(milestone)
        : `Finish ${waiting.length > 0 ? waiting.join(", ") : "the earlier milestone"} first, then run it.`,
      weight: (dependants.get(milestone.id) ?? 0) * 2 + (failed ? 1 : 0),
      order,
    });
  }
  return blockers;
}

function stageBlocker(outcome: StageOutcome, order: number): Blocker | undefined {
  if (outcome.status === "done") return undefined;
  const label = STAGE_LABELS[outcome.stage] ?? "Smoke tests";
  const action: Record<string, string> = {
    needs_you: `Check the ${outcome.stage} dashboard and logs, fix the cause, then deploy again.`,
    rolled_back: `The previous deploy keeps serving. Read the logs of the new deploy, fix it, then redeploy ${outcome.stage}.`,
    skipped: "Fix the earlier stage first, then run the deploy again.",
  };
  const index = STAGE_ORDER.indexOf(outcome.stage);
  return {
    title: `Deploy: ${label}`,
    reason: outcome.detail,
    action: action[outcome.status] ?? "Check the deploy by hand.",
    weight: STAGE_WEIGHT - Math.max(index, 0),
    order: 1000 + order,
  };
}

function needsYou(input: BuildReportInput): Blocker[] {
  const stages: Blocker[] = [];
  for (const [order, outcome] of input.deploy.outcomes.entries()) {
    const blocker = stageBlocker(outcome, order);
    if (blocker) stages.push(blocker);
  }
  const all = [...milestoneBlockers(input.milestones), ...stages];
  return all.sort((a, b) => b.weight - a.weight || a.order - b.order);
}

function smokeLines(deploy: DeployResult): string[] {
  const machine = deploy.smoke.filter((entry) => !entry.manual);
  const manual = deploy.smoke.filter((entry) => entry.manual);
  return [
    "Checked by machine:",
    ...bulletsOrNone(machine.map((entry) => `- ${entry.ok ? "PASS" : "FAIL"}: ${entry.test} (${entry.detail.split("\n")[0] ?? ""})`)),
    "",
    "For you to check by hand (not run):",
    ...bulletsOrNone(manual.map((entry) => `- ${entry.test}`)),
  ];
}

function deployedLines(input: BuildReportInput): string[] {
  const commit = input.deployedCommit ? `commit \`${input.deployedCommit}\`` : "an unknown commit";
  const lines: string[] = [];
  for (const outcome of input.deploy.outcomes) {
    if (outcome.stage === "smoke") continue;
    const label = STAGE_LABELS[outcome.stage] ?? outcome.stage;
    if (outcome.status === "done") {
      lines.push(`- ${label}: ${outcome.url ?? "no public URL"}, deployed from ${commit}`);
    } else {
      lines.push(`- ${label}: ${outcome.status.replace("_", " ")}. ${outcome.detail.split("\n")[0] ?? ""}`);
    }
  }
  return lines;
}

function builtLines(milestones: MilestoneReport[]): string[] {
  const lines: string[] = [];
  for (const milestone of milestones) {
    lines.push(`### ${milestone.id} ${milestone.title}: ${milestone.status.replace("_", " ")}`);
    const where = [milestone.branch ? `branch \`${milestone.branch}\`` : "", milestone.commit ? `commit \`${milestone.commit}\`` : ""]
      .filter((part) => part !== "")
      .join(", ");
    lines.push(`- ${where || "no commit"}`);
    lines.push(`- Tokens: ${fmt(milestone.tokens)}, retries: ${milestone.retries}`);
    for (const item of milestone.acceptance) lines.push(`- [${item.ok ? "x" : " "}] ${item.line}`);
    lines.push("");
  }
  return lines;
}

function manualSteps(input: BuildReportInput, blockers: Blocker[]): string[] {
  const fromSmoke = input.deploy.smoke.filter((entry) => entry.manual).map((entry) => `- [ ] ${entry.test}`);
  const fromBlockers = blockers.map((blocker) => `- [ ] ${blocker.title}: ${blocker.action}`);
  return [...fromSmoke, ...fromBlockers];
}

export function renderBuildReport(input: BuildReportInput): string {
  const done = input.milestones.filter((milestone) => milestone.status === "done").length;
  const live = input.deploy.outcomes.filter((outcome) => outcome.stage !== "smoke" && outcome.status === "done").length;
  const blockers = needsYou(input);
  const summary =
    `${done} of ${count(input.milestones.length, "milestone")} built, ${count(live, "service")} live, ` +
    `${count(blockers.length, "thing")} need${blockers.length === 1 ? "s" : ""} you.`;
  const lines = [
    `# Build report: ${input.planName}`,
    "",
    `Night \`${input.nightId}\`. ${summary}`,
    "",
    ...(input.sonarGateRun === false ? ["Sonar gate: not run (publish is off, so nothing was checked by SonarQube).", ""] : []),
    "## Live URLs",
    "",
    ...bulletsOrNone(deployedLines(input)),
    "",
    "### Smoke tests",
    "",
    ...smokeLines(input.deploy),
    "",
    "## Built",
    "",
    ...(input.milestones.length > 0 ? builtLines(input.milestones) : ["None.", ""]),
    "## Needs you",
    "",
    ...bulletsOrNone(
      blockers.map((blocker, index) => `${index + 1}. **${blocker.title}**: ${blocker.reason.split("\n")[0] ?? ""} What to do: ${blocker.action}`),
    ),
    "",
    "## Guardrails",
    "",
    ...bulletsOrNone(input.guardrails.map((hit) => `- Rule \`${hit.rule}\` hit in \`${hit.file}\`${hit.at ? ` at ${hit.at}` : ""}`)),
    "",
    "## Manual steps",
    "",
    ...bulletsOrNone(manualSteps(input, blockers)),
    "",
    "## What went wrong",
    "",
    ...bulletsOrNone(input.events.map((event) => `- ${event.at} ${event.kind}: ${event.message}`)),
    "",
    "## Changes during the night",
    "",
    ...bulletsOrNone(input.changes.map((change) => `- ${change}`)),
    "",
    "## Tokens",
    "",
    `Used ${fmt(input.tokens.used)} of ${fmt(input.tokens.budget)} tokens (${percent(input.tokens)}).`,
    "",
  ];
  return redact(lines.join("\n"), input.secrets);
}

function percent(tokens: { used: number; budget: number }): string {
  if (tokens.budget <= 0) return "no budget set";
  return `${Math.round((tokens.used / tokens.budget) * 100)}%`;
}
