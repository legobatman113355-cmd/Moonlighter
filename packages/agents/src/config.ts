import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";

export interface Config {
  /** Local clone of the repo the crew works on. */
  repo: string;
  baseBranch: string;
  /** Ledger, checkpoints and worktrees. Kept out of the repo (and out of OneDrive). */
  stateDir: string;
  /** Where night logs and morning reports are written. */
  runsDir: string;
  guardrailsFile: string;
  setupCommand: string | null;
  testCommand: string;
  tirionCommand: string[];
  taskTimeoutMinutes: number;
  budgetTokens: number;
  maxTasks: number;
  /** When false, nothing leaves the laptop: no push, no PR, no Sonar gate. */
  publish: boolean;
  sonar: { url: string; projectKey: string | null; gateTimeoutMinutes: number };
}

export function loadConfig(file: string): Config {
  const path = resolve(file);
  const root = dirname(path);
  const raw = (parse(readFileSync(path, "utf8")) ?? {}) as Record<string, any>;
  const need = (key: string): string => {
    if (typeof raw[key] !== "string" || raw[key] === "") throw new Error(`${path}: "${key}" is required`);
    return raw[key];
  };
  const dir = (value: string) => resolve(root, value.replace(/^~(?=[/\\]|$)/, homedir()));
  return {
    repo: dir(need("repo")),
    baseBranch: raw.base_branch ?? "main",
    stateDir: dir(raw.state_dir ?? "~/.moonlighter"),
    runsDir: dir(raw.runs_dir ?? "runs"),
    guardrailsFile: dir(raw.guardrails ?? "guardrails.yaml"),
    setupCommand: raw.setup_command ?? null,
    testCommand: need("test_command"),
    tirionCommand: raw.tirion_command ?? ["tirion"],
    taskTimeoutMinutes: raw.task_timeout_minutes ?? 30,
    budgetTokens: raw.budget_tokens ?? 2_000_000,
    maxTasks: raw.max_tasks ?? 25,
    publish: raw.publish ?? false,
    sonar: {
      url: (raw.sonar?.url ?? "https://sonarcloud.io").replace(/\/+$/, ""),
      projectKey: raw.sonar?.project_key ?? null,
      gateTimeoutMinutes: raw.sonar?.gate_timeout_minutes ?? 15,
    },
  };
}
