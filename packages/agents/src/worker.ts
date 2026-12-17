import { readFileSync, rmSync } from "node:fs";
import { tokensFromChars } from "@moonlighter/budget";
import type { Config } from "./config.ts";
import { run, untrustedEnv } from "./exec.ts";

export interface WorkerResult {
  ok: boolean;
  summary: string;
  tokens: number;
  tokensEstimated: boolean;
}

/** Sums input and output token counts from Tirion's `usage.session`, whatever their exact key style. */
export function tokensFromUsage(usage: unknown): number | null {
  if (typeof usage !== "object" || usage === null) return null;
  let total = 0;
  let found = false;
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === "number" && /^(input|output|prompt|completion)_?tokens$/i.test(key)) {
      total += value;
      found = true;
    }
  }
  return found ? total : null;
}

/** Tells Tirion how the tests are run, so it does not burn turns on a shell that cannot run them. */
function withTestHint(config: Config, prompt: string): string {
  if (!config.testCommand) return prompt;
  const windows = process.platform === "win32" ? " On Windows, if PowerShell refuses to run npm scripts, use npm.cmd instead." : "";
  return `${prompt}\n\nThe tests are run with: ${config.testCommand}${windows}`;
}

export async function runTirion(
  config: Config,
  options: { worktree: string; prompt: string; resultFile: string; pidFile: string },
): Promise<WorkerResult> {
  const [command, ...prefix] = config.tirionCommand;
  if (!command) throw new Error("tirion_command is empty");
  rmSync(options.resultFile, { force: true });
  const seconds = config.taskTimeoutMinutes * 60;
  const result = await run(
    command,
    [
      ...prefix,
      "--prompt", withTestHint(config, options.prompt),
      "--format", "text",
      "--result-file", options.resultFile,
      "--cd", options.worktree,
      "--access", "workspace",
      "--timeout", String(seconds),
    ],
    {
      cwd: options.worktree,
      env: untrustedEnv(),
      pidFile: options.pidFile,
      timeoutMs: (seconds + 60) * 1000,
    },
  );

  let report: any = null;
  try {
    report = JSON.parse(readFileSync(options.resultFile, "utf8"));
  } catch {
    // No result file: fall back to the exit code and stdout.
  }
  const reported = tokensFromUsage(report?.usage?.session);
  const summary = String(report?.final_text ?? result.stdout).trim();
  const status = report?.outcome?.status ?? "completed";
  // Tirion calls a run "incomplete" when its own check fails, for example because its shell cannot run
  // the test command. That says nothing about the code, and the Verifier runs the real tests next, so
  // an incomplete run that did change things goes on to the Verifier instead of being redone.
  const wentOnToWork = result.code === 1 && status === "incomplete" && report?.incomplete?.had_tool_successes === true;
  const completed = (result.code === 0 && status === "completed") || wentOnToWork;
  return {
    ok: completed,
    summary: completed ? summary : `${summary}\n${result.stderr}`.trim().slice(-4000),
    tokens: reported ?? tokensFromChars(options.prompt.length + result.stdout.length + result.stderr.length),
    tokensEstimated: reported === null,
  };
}
