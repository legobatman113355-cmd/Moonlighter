import type { Config } from "@moonlighter/agents";
import { UnattendedError } from "@moonlighter/daemon";
import { lintPlan, parsePlan, preview, runBuild, sleepRefusalLines, type BuildDeps, type LintIssue } from "@moonlighter/builder";
import { loadPolicy } from "@moonlighter/policy";

/** The exit code for a refused unattended build, the same as a tripwire. */
const EXIT_TRIPWIRE = 3;

export interface BuildResult {
  code: number;
  lines: string[];
}

export interface BuildOptions {
  budgetTokens?: number;
}

function describeIssue(issue: LintIssue): string {
  const where = issue.milestone === undefined ? "" : ` ${issue.milestone}`;
  return `${issue.severity} ${issue.rule}${where}: ${issue.message}`;
}

function lint(text: string, options: BuildOptions): BuildResult {
  const plan = parsePlan(text);
  const issues = lintPlan(plan, { rawText: text, budgetTokens: options.budgetTokens });
  const errors = issues.filter((issue) => issue.severity === "error").length;
  const warnings = issues.length - errors;
  return {
    code: errors > 0 ? 1 : 0,
    lines: [...issues.map(describeIssue), `${errors} error(s), ${warnings} warning(s)`],
  };
}

export interface BuildStartOptions {
  planFile: string;
  deploy: boolean;
  pullThePlugMinutes?: number;
  allowSleep?: boolean;
}

/** A sentence when the guardrails file is not the build profile (or cannot be read), otherwise null. */
export function buildProfileProblem(guardrailsFile: string): string | null {
  try {
    if (loadPolicy(guardrailsFile).profile === "build") return null;
  } catch (error) {
    return (error as Error).message;
  }
  return `moonlighter build start needs the build guardrail profile: add "profile: build" to ${guardrailsFile}.`;
}

/** `moonlighter build start`: refuses anything but the build profile, then runs the whole build. */
export async function buildStart(config: Config, options: BuildStartOptions, deps: Partial<BuildDeps> = {}): Promise<BuildResult> {
  const problem = buildProfileProblem(config.guardrailsFile);
  if (problem !== null) return { code: 1, lines: [problem] };
  try {
    // Unattended by default: the night refuses to start when sleep protection is not confirmed.
    const guarded = options.allowSleep === true ? config : { ...config, requireAwake: true };
    const outcome = await runBuild(guarded, options, deps);
    return { code: outcome.code, lines: [outcome.summary] };
  } catch (error) {
    if (error instanceof UnattendedError) return { code: EXIT_TRIPWIRE, lines: sleepRefusalLines(error.problems) };
    throw error;
  }
}

/** `moonlighter build lint|preview`: the file text in, the exit code and the lines to print out. */
export function buildCommand(subcommand: string, text: string, options: BuildOptions = {}): BuildResult {
  try {
    if (subcommand === "lint") return lint(text, options);
    if (subcommand === "preview") {
      return { code: 0, lines: [preview(parsePlan(text), { budgetTokens: options.budgetTokens })] };
    }
    return { code: 1, lines: [`unknown build subcommand "${subcommand}"; use lint or preview`] };
  } catch (error) {
    return { code: 1, lines: [(error as Error).message] };
  }
}
