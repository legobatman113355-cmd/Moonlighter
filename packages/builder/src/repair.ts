import { git, killOrphan, resetWorktree, runTirion, verify, type Config } from "@moonlighter/agents";
import { Ledger, ledgerPath } from "@moonlighter/daemon";
import { loadPolicy } from "@moonlighter/policy";
import { BUILD_RULES } from "./milestones.ts";

export interface RepairInput {
  stage: string;
  service?: string;
  output: string;
  worktree: string;
  round: number;
}

export function buildBranchName(nightId: string): string {
  return `moonlighter/${nightId}/build`;
}

export function repairPrompt(input: Pick<RepairInput, "stage" | "service" | "output" | "round">): string {
  const where = input.service === undefined ? "" : ` (service ${input.service})`;
  return [
    `The project fails at its "${input.stage}" step${where}. This is repair round ${input.round}.`,
    `Failure output:\n${input.output}`,
    "Fix the cause in the project code so that the step passes. Change as little as you can.",
    BUILD_RULES,
  ].join("\n\n");
}

/** The id of the newest night in the ledger, or null when there is none. */
function latestNightId(config: Config): string | null {
  const ledger = new Ledger(ledgerPath(config));
  try {
    return ledger.latestNight()?.id ?? null;
  } finally {
    ledger.close();
  }
}

function recordSpend(config: Config, night: string, tokens: number, estimated: boolean): void {
  const ledger = new Ledger(ledgerPath(config));
  try {
    ledger.addSpend(night, "repair", tokens, estimated);
  } finally {
    ledger.close();
  }
}

/**
 * Runs one Tirion task in `input.worktree` with the failure output, checks it like a normal task
 * (guardrails, then the project's tests), and commits it on top of the build branch. True only when
 * a verified commit was made.
 */
export async function repairOnBuildBranch(config: Config, input: RepairInput): Promise<boolean> {
  const night = latestNightId(config);
  if (night === null) return false;
  const branch = buildBranchName(night);
  const base = (await git(config.repo, "rev-parse", `${branch}^{commit}`)).trim();
  const pidFile = `${input.worktree}.pid`;
  killOrphan(pidFile);
  await resetWorktree(input.worktree, base);
  const result = await runTirion(config, {
    worktree: input.worktree,
    prompt: repairPrompt(input),
    pidFile,
    resultFile: `${input.worktree}.result.json`,
  });
  recordSpend(config, night, result.tokens, result.tokensEstimated);
  if (!result.ok) return false;
  killOrphan(pidFile);
  const verdict = await verify(config, loadPolicy(config.guardrailsFile), input.worktree, base, pidFile);
  killOrphan(pidFile);
  if (verdict.status !== "pass") return false;
  const message = [
    `Repair ${input.stage}, round ${input.round}`,
    "",
    `Moonlighter-Night: ${night}`,
    `Moonlighter-Task: repair-${input.stage}-${input.round}`,
  ].join("\n");
  const sha = (await git(config.repo, "commit-tree", verdict.tree, "-p", base, "-m", message)).trim();
  await git(config.repo, "update-ref", `refs/heads/${branch}`, sha, base);
  await resetWorktree(input.worktree, sha);
  return true;
}
