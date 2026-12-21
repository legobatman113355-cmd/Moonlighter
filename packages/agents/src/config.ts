import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
  /** Optional goals.yaml; null when no goals are set. */
  goalsFile: string | null;
  setupCommand: string | null;
  testCommand: string;
  tirionCommand: string[];
  taskTimeoutMinutes: number;
  /** How many times a task waits out a provider outage before it is given up on. */
  providerRetries: number;
  /** The first wait; each further wait is one step longer (60s, 120s, 180s...). */
  providerBackoffSeconds: number;
  budgetTokens: number;
  maxTasks: number;
  /** When false, nothing leaves the laptop: no push, no PR, no Sonar gate. */
  publish: boolean;
  /** Keep the machine awake (lid closed, no sleep) and watch the battery while a night runs. */
  awake: boolean;
  /** When true, a night does not start unless awake mode is confirmed to work. Default false. */
  requireAwake: boolean;
  /** On battery below this charge, no new task is started until power is back. */
  minBatteryPercent: number;
  /** How long a night waits for a top-up reply when the budget runs out. 0 = do not ask or wait. */
  topupWaitMinutes: number;
  /** Most extra tokens a night accepts in total, however many top-ups arrive. */
  maxTopupTokens: number;
  sonar: { url: string; projectKey: string | null; gateTimeoutMinutes: number };
  /** The phone API served by `moonlighter start`. Off by default. */
  api: { enabled: boolean; host: string; port: number };
  /** The cloud relay (a Supabase database the web app and this laptop both reach). Off by default. */
  cloud: { enabled: boolean; syncSeconds: number };
  /** Settings for `moonlighter build start`. */
  build: BuildConfig;
}

export interface BuildConfig {
  /** How many times the local integration or the smoke tests may ask for a repair. 1 to 5. */
  repairRounds: number;
  /** Deploy stages that wait for an approval message before they run. */
  approveBefore: string[];
  /** What happens to a gated stage when nobody answers in time. */
  approvalDefault: "proceed" | "stop";
  approvalWaitMinutes: number;
  /** The deploy stops starting new stages after this many failed stages in a row. */
  maxConsecutiveFailures: number;
  /**
   * A milestone that runs longer than this many minutes is parked and retried at the end of the night.
   * Only set when the config file sets it; read it with `milestoneWallClockMinutes()`.
   */
  milestoneWallClockMinutes?: number;
}

export const DEFAULT_MILESTONE_WALL_CLOCK_MINUTES = 90;

/** The wall-clock cap of one milestone in minutes: the configured value, or 90. */
export function milestoneWallClockMinutes(build: BuildConfig): number {
  return build.milestoneWallClockMinutes ?? DEFAULT_MILESTONE_WALL_CLOCK_MINUTES;
}

function readBuild(path: string, value: unknown): BuildConfig {
  const raw = (value ?? {}) as Record<string, unknown>;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${path}: "build" must be a mapping`);
  const repairRounds = raw.repair_rounds ?? 3;
  if (typeof repairRounds !== "number" || !Number.isInteger(repairRounds) || repairRounds < 1 || repairRounds > 5) {
    throw new Error(`${path}: "build.repair_rounds" must be a whole number from 1 to 5`);
  }
  const approveBefore = raw.approve_before ?? [];
  if (!Array.isArray(approveBefore) || approveBefore.some((stage) => typeof stage !== "string" || stage.trim() === "")) {
    throw new Error(`${path}: "build.approve_before" must be a list of stage names`);
  }
  const approvalDefault = raw.approval_default ?? "stop";
  if (approvalDefault !== "proceed" && approvalDefault !== "stop") {
    throw new Error(`${path}: "build.approval_default" must be "proceed" or "stop"`);
  }
  const waitMinutes = raw.approval_wait_minutes ?? 30;
  if (typeof waitMinutes !== "number" || !Number.isFinite(waitMinutes) || waitMinutes < 0) {
    throw new Error(`${path}: "build.approval_wait_minutes" must be a number, zero or more`);
  }
  const failures = raw.max_consecutive_failures ?? 3;
  if (typeof failures !== "number" || !Number.isInteger(failures) || failures < 1) {
    throw new Error(`${path}: "build.max_consecutive_failures" must be a whole number, 1 or more`);
  }
  const wallClock = raw.milestone_wall_clock_minutes;
  if (wallClock !== undefined && wallClock !== null && (typeof wallClock !== "number" || !Number.isFinite(wallClock) || wallClock <= 0)) {
    throw new Error(`${path}: "build.milestone_wall_clock_minutes" must be a number greater than zero`);
  }
  const build: BuildConfig = {
    repairRounds,
    approveBefore: (approveBefore as string[]).map((stage) => stage.trim()),
    approvalDefault,
    approvalWaitMinutes: waitMinutes,
    maxConsecutiveFailures: failures,
  };
  if (typeof wallClock === "number") build.milestoneWallClockMinutes = wallClock;
  return build;
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  return value.startsWith("~/") || value.startsWith("~\\") ? join(homedir(), value.slice(2)) : value;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

export function loadConfig(file: string): Config {
  const path = resolve(file);
  const root = dirname(path);
  const raw = (parse(readFileSync(path, "utf8")) ?? {}) as Record<string, any>;
  const need = (key: string): string => {
    if (typeof raw[key] !== "string" || raw[key] === "") throw new Error(`${path}: "${key}" is required`);
    return raw[key];
  };
  const nonNegative = (key: string, fallback: number): number => {
    const value = raw[key] ?? fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`${path}: "${key}" must be a number, zero or more`);
    }
    return value;
  };
  const api = (raw.api ?? {}) as Record<string, any>;
  const apiPort = api.port ?? 8787;
  if (typeof apiPort !== "number" || !Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) {
    throw new Error(`${path}: "api.port" must be a whole number from 1 to 65535`);
  }
  if (api.host !== undefined && (typeof api.host !== "string" || api.host === "")) {
    throw new Error(`${path}: "api.host" must be a non-empty string`);
  }
  const cloud = (raw.cloud ?? {}) as Record<string, any>;
  const syncSeconds = cloud.sync_seconds ?? 4;
  if (typeof syncSeconds !== "number" || !Number.isFinite(syncSeconds) || syncSeconds < 2 || syncSeconds > 300) {
    throw new Error(`${path}: "cloud.sync_seconds" must be a number from 2 to 300`);
  }
  const dir = (value: string) => resolve(root, expandHome(value));
  return {
    repo: dir(need("repo")),
    baseBranch: raw.base_branch ?? "main",
    stateDir: dir(raw.state_dir ?? "~/.moonlighter"),
    runsDir: dir(raw.runs_dir ?? "runs"),
    guardrailsFile: dir(raw.guardrails ?? "guardrails.yaml"),
    goalsFile: raw.goals ? dir(raw.goals) : null,
    setupCommand: raw.setup_command ?? null,
    testCommand: need("test_command"),
    tirionCommand: raw.tirion_command ?? ["tirion"],
    taskTimeoutMinutes: raw.task_timeout_minutes ?? 30,
    providerRetries: raw.provider_retries ?? 5,
    providerBackoffSeconds: raw.provider_backoff_seconds ?? 60,
    budgetTokens: raw.budget_tokens ?? 2_000_000,
    maxTasks: raw.max_tasks ?? 25,
    publish: raw.publish ?? false,
    awake: raw.awake ?? true,
    requireAwake: raw.require_awake === true,
    minBatteryPercent: raw.min_battery_percent ?? 20,
    topupWaitMinutes: nonNegative("topup_wait_minutes", 30),
    maxTopupTokens: nonNegative("max_topup_tokens", 1_000_000),
    sonar: {
      url: trimTrailingSlashes(raw.sonar?.url ?? "https://sonarcloud.io"),
      projectKey: raw.sonar?.project_key ?? null,
      gateTimeoutMinutes: raw.sonar?.gate_timeout_minutes ?? 15,
    },
    api: { enabled: api.enabled === true, host: api.host ?? "127.0.0.1", port: apiPort },
    cloud: { enabled: cloud.enabled === true, syncSeconds },
    build: readBuild(path, raw.build),
  };
}
