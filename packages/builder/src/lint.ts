import { isAbsolute } from "node:path";
import { orderMilestones, PlanOrderError } from "./plan.ts";
import type { BuildPlan, Milestone } from "./plan.ts";
import { estimateMilestoneTokens } from "./milestones.ts";

export interface LintIssue {
  rule: string;
  severity: "error" | "warning";
  message: string;
  milestone?: string;
}

export interface LintOptions {
  budgetTokens?: number;
  rawText?: string;
}

export const SUPPORTED = {
  backend: ["node-express", "fastapi"],
  frontend: ["react-vite", "nextjs"],
  database: ["supabase-postgres"],
  deploy: { backend: ["render"], frontend: ["vercel"] },
};

const ENV_PREFIXES = ["SUPABASE_", "VITE_", "JWT_", "RENDER_", "VERCEL_"];
const BACKTICK_COMMAND = /`[^`]+`/;
const HTTP_CHECK = /^(GET|POST|PUT|PATCH|DELETE)\s+\S+\s+returns\s+\d{3}/i;
const UPPER_SNAKE = /\b[A-Z][A-Z0-9_]*\b/g;
const SECRET_VALUE = /(KEY|SECRET|TOKEN|PASSWORD)\s*[:=]\s*\S{12,}/;

function error(rule: string, message: string, milestone?: string): LintIssue {
  return milestone === undefined
    ? { rule, severity: "error", message }
    : { rule, severity: "error", message, milestone };
}

function isCheckable(line: string): boolean {
  const trimmed = line.trim();
  return (
    BACKTICK_COMMAND.test(trimmed) ||
    HTTP_CHECK.test(trimmed) ||
    trimmed.toLowerCase().startsWith("e2e:")
  );
}

function checkAcceptance(plan: BuildPlan): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const milestone of plan.milestones) {
    if (!milestone.acceptance.some(isCheckable)) {
      issues.push(
        error(
          "acceptance-checkable",
          `Milestone ${milestone.id} has no machine-checkable acceptance line`,
          milestone.id,
        ),
      );
    }
  }
  return issues;
}

function checkDependencies(plan: BuildPlan): LintIssue[] {
  try {
    orderMilestones(plan);
    return [];
  } catch (caught) {
    if (caught instanceof PlanOrderError) return [error(caught.rule, caught.message)];
    throw caught;
  }
}

function undeclaredEnvNames(milestone: Milestone, declared: Set<string>): string[] {
  const text = `${milestone.body}\n${milestone.acceptance.join("\n")}`;
  const names = new Set<string>();
  for (const match of text.matchAll(UPPER_SNAKE)) {
    const name = match[0];
    if (ENV_PREFIXES.some((prefix) => name.startsWith(prefix)) && !declared.has(name)) {
      names.add(name);
    }
  }
  return [...names];
}

function checkEnv(plan: BuildPlan): LintIssue[] {
  const declared = new Set([...(plan.env.backend ?? []), ...(plan.env.frontend ?? [])]);
  return plan.milestones.flatMap((milestone) =>
    undeclaredEnvNames(milestone, declared).map((name) =>
      error(
        "env-declared",
        `Milestone ${milestone.id} uses ${name}, which is not listed under env.backend or env.frontend`,
        milestone.id,
      ),
    ),
  );
}

function unsupported(field: string, value: string | undefined, allowed: string[]): LintIssue[] {
  if (value === undefined || allowed.includes(value)) return [];
  return [
    error(
      "stack-supported",
      `${field} "${value}" is not supported; use one of: ${allowed.join(", ")}`,
    ),
  ];
}

function checkStack(plan: BuildPlan): LintIssue[] {
  return [
    ...unsupported("stack.backend", plan.stack.backend, SUPPORTED.backend),
    ...unsupported("stack.frontend", plan.stack.frontend, SUPPORTED.frontend),
    ...unsupported("stack.database", plan.stack.database, SUPPORTED.database),
    ...unsupported("deploy.backend", plan.deploy.backend, SUPPORTED.deploy.backend),
    ...unsupported("deploy.frontend", plan.deploy.frontend, SUPPORTED.deploy.frontend),
  ];
}

function checkSmokeTests(plan: BuildPlan): LintIssue[] {
  return plan.smokeTests.length > 0
    ? []
    : [error("smoke-test-present", "The plan has no smoke tests")];
}

const SERVICE_NAME = /^[A-Za-z0-9_-]+$/;

/** True for a path that stays inside the project: relative, with no `..` segment. */
export function isSafeRelativePath(path: string): boolean {
  if (path.trim() === "" || isAbsolute(path) || path.startsWith("/") || path.startsWith("\\")) return false;
  if (path.length > 1 && path[1] === ":") return false;
  return !path.split(/[\\/]/).includes("..");
}

function checkRunEntry(label: string, command: string, cwd: string): LintIssue[] {
  const issues: LintIssue[] = [];
  if (command.trim() === "") issues.push(error("run-valid", `run: ${label} has an empty command`));
  if (!isSafeRelativePath(cwd)) {
    issues.push(error("run-valid", `run: ${label} has cwd "${cwd}", which must be a relative path inside the project without ".."`));
  }
  return issues;
}

function checkRun(plan: BuildPlan): LintIssue[] {
  if (plan.run === undefined) return [];
  const issues: LintIssue[] = [];
  const seen = new Set<string>();
  for (const service of plan.run.services) {
    const label = `service "${service.name}"`;
    if (service.name.trim() === "") {
      issues.push(error("run-valid", "run: a service has no name"));
    } else if (!SERVICE_NAME.test(service.name)) {
      issues.push(error("run-valid", `run: ${label} may only use letters, digits, "-" and "_"`));
    } else if (seen.has(service.name)) {
      issues.push(error("run-valid", `run: service name "${service.name}" is used more than once`));
    }
    seen.add(service.name);
    issues.push(...checkRunEntry(label, service.command, service.cwd));
  }
  if (plan.run.e2e) issues.push(...checkRunEntry("e2e", plan.run.e2e.command, plan.run.e2e.cwd));
  return issues;
}

function checkUniqueIds(plan: BuildPlan): LintIssue[] {
  const seen = new Set<string>();
  const reported = new Set<string>();
  const issues: LintIssue[] = [];
  for (const { id } of plan.milestones) {
    if (seen.has(id) && !reported.has(id)) {
      reported.add(id);
      issues.push(error("milestone-ids-unique", `Milestone id ${id} is used more than once`, id));
    }
    seen.add(id);
  }
  return issues;
}

export function estimateTokens(plan: BuildPlan): number {
  return plan.milestones.reduce((sum, milestone) => sum + estimateMilestoneTokens(milestone), 0);
}

function checkSize(plan: BuildPlan, budgetTokens: number | undefined): LintIssue[] {
  const estimate = estimateTokens(plan);
  if (budgetTokens === undefined || estimate <= budgetTokens) return [];
  return [
    {
      rule: "size-estimate",
      severity: "warning",
      message: `Estimated ${estimate} tokens exceeds the budget of ${budgetTokens}`,
    },
  ];
}

function checkSecrets(rawText: string): LintIssue[] {
  const issues: LintIssue[] = [];
  rawText.split(/\r?\n/).forEach((line, index) => {
    if (SECRET_VALUE.test(line)) {
      issues.push(error("secret-value", `Line ${index + 1} looks like it contains a secret value`));
    }
  });
  return issues;
}

export function lintPlan(plan: BuildPlan, options: LintOptions = {}): LintIssue[] {
  return [
    ...checkAcceptance(plan),
    ...checkDependencies(plan),
    ...checkEnv(plan),
    ...checkStack(plan),
    ...checkSmokeTests(plan),
    ...checkUniqueIds(plan),
    ...checkRun(plan),
    ...checkSize(plan, options.budgetTokens),
    ...(options.rawText === undefined ? [] : checkSecrets(options.rawText)),
  ];
}

function previewMilestone(milestone: Milestone, position: number): string[] {
  const depends = milestone.dependsOn.length > 0 ? milestone.dependsOn.join(", ") : "none";
  return [
    `${position}. ${milestone.id} ${milestone.title} [${milestone.area}] depends on: ${depends}`,
    ...milestone.acceptance.map((line) => `   - ${line}`),
  ];
}

export function preview(plan: BuildPlan, options: { budgetTokens?: number } = {}): string {
  const lines = orderMilestones(plan).flatMap((milestone, index) =>
    previewMilestone(milestone, index + 1),
  );
  lines.push(`Estimated tokens: ${estimateTokens(plan)}`);
  if (options.budgetTokens !== undefined) lines.push(`Budget tokens: ${options.budgetTokens}`);
  return lines.join("\n");
}
