import { assertPushAllowed } from "@moonlighter/policy";
import type { Config } from "./config.ts";
import { run } from "./exec.ts";
import { git } from "./git.ts";
import { SonarClient } from "./sonar.ts";

export type GateResult =
  | { status: "not_run"; reason: string }
  | { status: "passed" | "failed" | "timed_out"; pr: number; url: string };

async function gh(cwd: string, ...args: string[]): Promise<string> {
  const result = await run("gh", args, { cwd });
  if (result.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/**
 * Pushes the task branch, opens a draft PR and waits for SonarQube Cloud to analyse it.
 * The PR leaves draft only if the gate passes. Safe to run again after a kill.
 */
export async function sonarGate(
  config: Config,
  task: { title: string; branch: string; sha: string },
): Promise<GateResult> {
  if (!config.publish) return { status: "not_run", reason: "publish is off; the branch is local only" };
  if (!config.sonar.projectKey) return { status: "not_run", reason: "sonar.project_key is not set" };
  assertPushAllowed(task.branch, config.baseBranch);

  await git(config.repo, "push", "origin", `${task.sha}:refs/heads/${task.branch}`);
  const existing = JSON.parse(
    await gh(config.repo, "pr", "list", "--head", task.branch, "--state", "open", "--json", "number,url"),
  ) as { number: number; url: string }[];
  let pr = existing[0];
  if (!pr) {
    const url = (
      await gh(
        config.repo, "pr", "create", "--draft",
        "--base", config.baseBranch, "--head", task.branch,
        "--title", task.title,
        "--body", "Opened by Moonlighter. Stays a draft until the SonarQube quality gate passes.",
      )
    ).trim();
    pr = { number: Number(/\/pull\/(\d+)/.exec(url)?.[1]), url };
  }

  const sonar = new SonarClient(config.sonar.url, config.sonar.projectKey, process.env.SONAR_TOKEN);
  const deadline = Date.now() + config.sonar.gateTimeoutMinutes * 60_000;
  while (Date.now() < deadline) {
    const status = await sonar.pullRequestGate(pr.number, task.sha).catch(() => null);
    if (status === "OK") {
      await gh(config.repo, "pr", "ready", String(pr.number));
      return { status: "passed", pr: pr.number, url: pr.url };
    }
    if (status === "ERROR") return { status: "failed", pr: pr.number, url: pr.url };
    await new Promise((r) => setTimeout(r, 20_000));
  }
  return { status: "timed_out", pr: pr.number, url: pr.url };
}
