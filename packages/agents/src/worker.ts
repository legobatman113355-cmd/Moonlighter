import { readFileSync, rmSync } from "node:fs";
import { tokensFromChars } from "@moonlighter/budget";
import type { Config } from "./config.ts";
import { run, untrustedEnv } from "./exec.ts";

export interface WorkerResult {
  ok: boolean;
  summary: string;
  tokens: number;
  tokensEstimated: boolean;
  /** Tirion never got going (provider outage, lost connection): waiting and trying again is worthwhile. */
  transient?: true;
  /** The provider's allowance is used up: seconds to wait for it to reset. Always comes with `transient`. */
  quotaWaitSeconds?: number;
}

const OUTAGE = /unavailable|server error|overloaded|rate.?limit|too many requests|connection (lost|reset|refused)|stream failed|temporar|try again|ECONN|ENOTFOUND/i;

/** The provider says its allowance is used up and when it comes back, for example "quota exhausted; resets in 2h 22m". */
const QUOTA = /quota exhausted/i;
const RESET = /resets in (?:(\d{1,3})h)?\s*(?:(\d{1,2})m)?/i;

/**
 * How long to wait for a used-up quota to reset: the stated time plus two minutes, never under ten minutes
 * or over twelve hours. Null when the text is not about a quota.
 */
export function quotaWaitSeconds(text: string): number | null {
  if (!QUOTA.test(text)) return null;
  const match = RESET.exec(text);
  const minutes = Number(match?.[1] ?? 0) * 60 + Number(match?.[2] ?? 0);
  return Math.min(Math.max(minutes * 60 + 120, 600), 12 * 3600);
}

/** Exit 75 is Tirion's own "connection lost, safe to run again". Otherwise it must have done nothing at all. */
export function isTransient(code: number, report: any, text: string): boolean {
  if (code === 75) return true;
  const didNothing = (report?.tools?.calls ?? 0) === 0;
  return didNothing && OUTAGE.test(text);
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

/**
 * Tirion's provider connection dying. It often happens in Tirion's closing step, after the work is done,
 * and Tirion then reports the whole run as failed.
 */
const PROVIDER_DIED = /provider stream failed|stopped before it answered/i;

/** Whether the worktree holds changes. Null when that cannot be told (not a git worktree). */
async function hasChanges(worktree: string): Promise<boolean | null> {
  const status = await run("git", ["status", "--porcelain"], { cwd: worktree, timeoutMs: 30_000 });
  return status.code === 0 ? status.stdout.trim().length > 0 : null;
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
  const failure = `${summary}\n${result.stderr}`.trim().slice(-4000);
  let transient = !completed && !result.timedOut && isTransient(result.code, report, failure);
  let handedOver = false;
  if (!completed && !result.timedOut && PROVIDER_DIED.test(failure)) {
    // The provider died. If files were edited first, the Verifier's real tests decide whether the work is
    // good; if nothing was edited, the run is worth repeating once the provider is back.
    const changed = await hasChanges(options.worktree);
    handedOver = changed === true;
    transient = !handedOver && (transient || changed === false);
  }
  const quota = !completed && !handedOver && !result.timedOut ? quotaWaitSeconds(failure) : null;
  if (quota !== null) transient = true;
  return {
    ok: completed || handedOver,
    summary: completed ? summary : handedOver ? `Tirion's provider failed after Tirion had edited files; the changes go to verification.\n${failure.slice(-600)}` : failure,
    tokens: reported ?? tokensFromChars(options.prompt.length + result.stdout.length + result.stderr.length),
    tokensEstimated: reported === null,
    ...(transient ? { transient: true as const } : {}),
    ...(quota === null ? {} : { quotaWaitSeconds: quota }),
  };
}
