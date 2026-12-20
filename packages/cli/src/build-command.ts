import { lintPlan, parsePlan, preview, type LintIssue } from "@moonlighter/builder";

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
