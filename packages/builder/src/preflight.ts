import { join } from "node:path";
import type { Config } from "@moonlighter/agents";
import { checkVault, REQUIRED_VAULT_NAMES } from "./deploy-context.ts";
import { estimateTokens, type LintIssue } from "./lint.ts";
import type { BuildPlan } from "./plan.ts";

export interface PreflightInput {
  config: Pick<Config, "stateDir" | "budgetTokens" | "publish">;
  plan: BuildPlan;
  issues: LintIssue[];
  deploy: boolean;
  allowSleep: boolean;
}

function onOff(on: boolean): string {
  return on ? "on" : "off";
}

/** The vault names that are present and missing. Names only: a value never leaves checkVault. */
function vaultLine(stateDir: string): string {
  const check = checkVault(join(stateDir, "vault.json"));
  const missing: string[] = check.ok ? [] : check.missing;
  const present = REQUIRED_VAULT_NAMES.filter((name) => !missing.includes(name));
  return `Vault names: present ${present.length > 0 ? present.join(", ") : "none"}; missing ${missing.length > 0 ? missing.join(", ") : "none"}`;
}

/** What a build is about to do, printed before it starts. Never contains a vault value. */
export function preflightLines(input: PreflightInput): string[] {
  const { config, plan, issues } = input;
  const errors = issues.filter((issue) => issue.severity === "error").length;
  const warnings = issues.length - errors;
  const estimate = estimateTokens(plan);
  return [
    "Pre-flight:",
    `  Plan lint: ${errors} error(s), ${warnings} warning(s)`,
    `  Budget: estimated ${estimate.toLocaleString("en-US")} tokens of ${config.budgetTokens.toLocaleString("en-US")}`,
    `  Deploy (--deploy): ${onOff(input.deploy)}`,
    `  ${vaultLine(config.stateDir)}`,
    `  Publish: ${onOff(config.publish)}`,
    `  Sonar gate: ${onOff(config.publish)}${config.publish ? "" : " (publish is off, so it will not run)"}`,
    `  Sleep protection required: ${input.allowSleep ? "no (--allow-sleep)" : "yes"}`,
  ];
}

/** Printed when an unattended build is refused because sleep protection is not confirmed. */
export function sleepRefusalLines(problems: string[], platform: NodeJS.Platform = process.platform): string[] {
  const fix =
    platform === "win32"
      ? "On Windows, close this terminal, open PowerShell or Windows Terminal with 'Run as administrator', and run the same command again. Or set the lid close action once by hand in Power Options."
      : "Fix the problem above, or keep the machine awake by hand.";
  return [
    ...problems,
    "moonlighter: the build was not started because sleep protection could not be confirmed.",
    fix,
    "If the laptop goes to sleep during a build, the build stops until it wakes; the running milestone may fail or time out and the night will be late or unfinished.",
    "To start anyway, add --allow-sleep.",
  ];
}
