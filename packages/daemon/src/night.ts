import { randomBytes, randomInt } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  readPower,
  shouldPause,
  startAwake,
  unattendedProblems,
  type AwakeHandle,
  type AwakeOptions,
  type PowerStatus,
} from "@moonlighter/awake";
import { forecast, nextTask, overrunFactor } from "@moonlighter/budget";
import {
  SonarClient,
  notify,
  evaluateGoals,
  loadGoals,
  planTasks,
  renderReport,
  type Config,
  type GoalStatus,
  type Outcome,
  type Task,
} from "@moonlighter/agents";
import { loadPolicy } from "@moonlighter/policy";
import { takeInbox } from "./inbox.ts";
import { Ledger, type Night } from "./ledger.ts";
import { acquireLock } from "./lock.ts";
import { fileLog } from "./log.ts";
import { stopFlagPath, takeStopRequest } from "./stop.ts";
import { runTask } from "./task.ts";

export interface NightOptions {
  /** Supplies the tasks for a new night. Not called when an interrupted night is being resumed. */
  plan: () => Promise<Task[]>;
  /** Goal statuses to record with a new night, so the report can show them. Not called on resume. */
  goals?: () => Promise<GoalStatus[]>;
  /** Kill this process once, at a random moment within this many minutes. */
  pullThePlugWithinMinutes?: number;
  /** Replaces the real awake mode and power reading. For tests, so they never touch the host. */
  awake?: {
    startAwake: (options: AwakeOptions) => Promise<AwakeHandle>;
    readPower: () => Promise<PowerStatus>;
  };
  /** How often to look at the power again while paused. Default 60 seconds. */
  powerPollMs?: number;
  /** Replaces the push notifier. For tests, so they never touch the network. Default `notify`. */
  notify?: (message: string) => Promise<unknown>;
  /** Replaces `topupWaitMinutes` as a wait in milliseconds. For tests. 0 = do not wait. */
  topupWaitMs?: number;
  /** How often to look for a top-up reply while waiting. Default 5 seconds. */
  topupPollMs?: number;
}

/** `require_awake` is on and awake mode is not confirmed, so the night was not started. */
export class UnattendedError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("\n"));
    this.name = "UnattendedError";
  }
}

export type NightStatus = "finished" | "tripwire" | "stopped";

interface PowerGate {
  readPower: () => Promise<PowerStatus>;
  minPercent: number;
  pollMs: number;
  stateDir: string;
  ledger: Ledger;
  night: string;
  log: (who: string, message: string) => void;
}

/**
 * Called before a task starts, never during one. Holds the night while the laptop is draining its
 * battery below the limit. Returns "stop" when a stop was requested while waiting.
 */
async function waitForPower(gate: PowerGate): Promise<"go" | "stop"> {
  let paused = false;
  for (;;) {
    const power = await gate.readPower().catch((): PowerStatus => ({ onBattery: false, percent: null }));
    if (!shouldPause(power, { minPercent: gate.minPercent })) {
      if (paused) {
        gate.log("power", "power-resume: power is fine again; continuing");
        gate.ledger.event(gate.night, "power-resume", `${power.percent ?? "?"}%, onBattery=${power.onBattery}`);
      }
      return "go";
    }
    if (!paused) {
      paused = true;
      const detail = `on battery at ${power.percent}% (below ${gate.minPercent}%)`;
      gate.log("power", `power-pause: ${detail}; waiting before the next task`);
      gate.ledger.event(gate.night, "power-pause", detail);
      await notify(`Moonlighter paused the night: ${detail}. Plug in to continue.`);
    }
    await sleep(gate.pollMs);
    if (takeStopRequest(gate.stateDir)) return "stop";
  }
}

interface TopupAsk {
  config: Config;
  options: NightOptions;
  ledger: Ledger;
  night: Night;
  open: Task[];
  history: { estimated: number; actual: number }[];
  log: (who: string, message: string) => void;
}

/** Whether a request for this amount was already recorded, and whether it was answered or expired. */
function topupState(events: { kind: string; detail: string }[], needed: number): "new" | "pending" | "answered" {
  let asked = -1;
  events.forEach((e, i) => {
    if (e.kind !== "topup-request") return;
    try {
      if (JSON.parse(e.detail).needed === needed) asked = i;
    } catch {
      // An unreadable request is not one we can match.
    }
  });
  if (asked < 0) return "new";
  return events.slice(asked + 1).some((e) => e.kind === "topup" || e.kind === "topup-expired") ? "answered" : "pending";
}

/**
 * Called when no open task fits the budget. Asks a human for a top-up (once per amount per night) and
 * waits for the answer. "granted": the budget grew; "none"/"expired": the night ends; "stop": a stop was requested.
 */
async function awaitTopup(ask: TopupAsk): Promise<"granted" | "expired" | "none" | "stop"> {
  const { config, options, ledger, night, open, history, log } = ask;
  const id = night.id;
  const waitMs = options.topupWaitMs ?? config.topupWaitMinutes * 60_000;
  if (waitMs <= 0) return "none";
  const given = () => ledger.budget(id) - night.budgetTokens;
  if (given() >= config.maxTopupTokens) {
    log("planner", `top-up limit of ${config.maxTopupTokens} tokens for this night is used up; not asking again`);
    return "none";
  }
  const factor = overrunFactor(history);
  const scaled = open.map((t) => ({ ...t, estimatedTokens: Math.ceil(t.estimatedTokens * factor) }));
  const needed = Math.ceil(forecast(scaled, ledger.budget(id) - ledger.spent(id).tokens).topUpNeeded);
  if (needed <= 0) return "none";
  const state = topupState(ledger.events(id), needed);
  if (state === "answered") return "none";

  if (state === "new") {
    ledger.event(id, "topup-request", JSON.stringify({ needed, tasks: open.map((t) => t.id) }));
    log("planner", `top-up requested: ${needed} more tokens would finish ${open.length} task(s)`);
    const message =
      `Moonlighter night ${id} dropped ${open.length} task(s): ${open.map((t) => `${t.id} (${t.title})`).join(", ")}. ` +
      `${needed} more tokens would finish them. Reply with: moonlighter topup ${needed}`;
    try {
      await (options.notify ?? notify)(message);
    } catch {
      // A failed push must never stop the night.
    }
  } else {
    log("planner", "top-up already requested before the restart; waiting again without a new notification");
  }

  const deadline = Date.now() + waitMs;
  for (;;) {
    if (takeStopRequest(config.stateDir)) {
      log("daemon", "stop requested while waiting for a top-up; the next start resumes this night");
      ledger.event(id, "stop", "stopped by `moonlighter stop`");
      return "stop";
    }
    let granted = false;
    for (const message of takeInbox(config.stateDir, ["topup"])) {
      const room = Math.max(0, config.maxTopupTokens - given());
      const tokens = Math.min(message.tokens, room);
      if (tokens < message.tokens) {
        const what = tokens > 0 ? `clamped to ${tokens}` : "ignored";
        log("daemon", `top-up of ${message.tokens} tokens ${what}: at most ${config.maxTopupTokens} per night`);
        ledger.event(id, "topup-capped", `${message.tokens} requested, ${tokens} applied, limit ${config.maxTopupTokens}`);
      }
      if (tokens <= 0) continue;
      ledger.event(id, "topup", JSON.stringify({ tokens }));
      log("planner", `top-up of ${tokens} tokens approved; the budget is now ${ledger.budget(id)}`);
      granted = true;
    }
    if (granted) return "granted";
    const left = deadline - Date.now();
    if (left <= 0) {
      ledger.event(id, "topup-expired", `no answer within ${Math.round(waitMs / 1000)}s`);
      log("planner", "no top-up arrived in time");
      return "expired";
    }
    await sleep(Math.min(options.topupPollMs ?? 5000, left));
  }
}

export function ledgerPath(config: Config): string {
  return join(config.stateDir, "ledger.db");
}

/** The planned tasks and where each goal stands, from one look at SonarQube. */
export async function planWithGoals(config: Config): Promise<{ tasks: Task[]; goals: GoalStatus[] }> {
  if (!config.sonar.projectKey) throw new Error("sonar.project_key is not set (or pass --tasks <file.json>)");
  const goals = loadGoals(config.goalsFile);
  const sonar = new SonarClient(config.sonar.url, config.sonar.projectKey, process.env.SONAR_TOKEN);
  const [issues, coverage] = await Promise.all([sonar.openIssues(), sonar.fileCoverage()]);
  return { tasks: planTasks(issues, coverage, config.maxTasks, goals), goals: evaluateGoals(goals, issues, coverage) };
}

export async function planFromSonar(config: Config): Promise<Task[]> {
  return (await planWithGoals(config)).tasks;
}

/** Goal statuses only; makes no SonarQube call when there are no goals. */
export async function goalStatuses(config: Config): Promise<GoalStatus[]> {
  return loadGoals(config.goalsFile).length === 0 ? [] : (await planWithGoals(config)).goals;
}

export function reportDir(config: Config, night: Night): string {
  return join(config.runsDir, `${night.startedAt.slice(0, 10)}-${night.id}`);
}

export async function runNight(config: Config, options: NightOptions): Promise<NightStatus> {
  const policy = loadPolicy(config.guardrailsFile);
  const release = await acquireLock(join(config.stateDir, "daemon.lock"));
  const ledger = new Ledger(ledgerPath(config));
  let awake: AwakeHandle | null = null;
  try {
    // A stop request from before this daemon started is stale.
    rmSync(stopFlagPath(config.stateDir), { force: true });
    const power = options.awake ?? { startAwake, readPower: () => readPower() };
    if (config.awake) awake = await power.startAwake({ stateDir: config.stateDir });
    if (config.requireAwake) {
      const problems = awake
        ? unattendedProblems(awake.notes)
        : ["Awake mode is switched off in the config (awake: false), so the machine may sleep. Set awake: true, or set require_awake: false."];
      if (problems.length > 0) throw new UnattendedError(problems);
    }
    let night = ledger.activeNight();
    const resuming = night !== null;
    if (!night) {
      const statuses = (await options.goals?.()) ?? [];
      night = {
        id: randomBytes(4).toString("hex"),
        startedAt: new Date().toISOString(),
        budgetTokens: config.budgetTokens,
        tasks: (await options.plan()).slice(0, config.maxTasks),
      };
      ledger.createNight(night);
      ledger.event(night.id, "night.start", `${night.tasks.length} tasks`);
      if (statuses.length > 0) {
        const saved = statuses.map(({ goal, met, detail }) => ({ title: goal.title, met, detail }));
        ledger.event(night.id, "goals", JSON.stringify(saved));
      }
    }
    const id = night.id;
    const log = fileLog(reportDir(config, night));
    log("daemon", resuming ? `night ${id}: restarted after an interruption` : `night ${id}: started with ${night.tasks.length} tasks`);
    if (resuming) ledger.event(id, "restart", "the daemon restarted and picked up the running night");
    for (const note of awake?.notes ?? []) log("awake", note);

    const alreadyPulled = ledger.events(id).some((e) => e.kind === "pull-the-plug");
    if (options.pullThePlugWithinMinutes && !alreadyPulled) {
      const delay = randomInt(0, Math.max(1, Math.ceil(options.pullThePlugWithinMinutes * 60_000)));
      setTimeout(() => {
        log("daemon", "pull-the-plug test: killing this process now");
        ledger.event(id, "pull-the-plug", `daemon pid ${process.pid} sent itself SIGKILL`);
        process.kill(process.pid, "SIGKILL");
      }, delay).unref();
    }

    const gate: PowerGate = {
      readPower: power.readPower,
      minPercent: config.minBatteryPercent,
      pollMs: options.powerPollMs ?? 60_000,
      stateDir: config.stateDir,
      ledger,
      night: id,
      log,
    };
    let status: "finished" | "tripwire" = "finished";
    for (;;) {
      // Between tasks only: a stop leaves the night `running` so the next start resumes it.
      if (takeStopRequest(config.stateDir) || (config.awake && (await waitForPower(gate)) === "stop")) {
        log("daemon", "stop requested: stopping between tasks; the next start resumes this night");
        ledger.event(id, "stop", "stopped by `moonlighter stop`");
        return "stopped";
      }
      for (const message of takeInbox(config.stateDir, ["instruction"])) {
        ledger.event(id, "instruction", JSON.stringify({ kind: message.kind, text: message.text }));
        log("daemon", `message from you (${message.kind}): ${message.text}`);
      }
      const open = night.tasks.filter((t) => ledger.step(id, t.id, "record") === undefined);
      // A task that was interrupted mid-way is finished before anything new is started.
      const ids = new Set(night.tasks.map((t) => t.id));
      const waiting = (t: Task): boolean =>
        (t.dependsOn ?? []).some((dep) => ids.has(dep) && ledger.step(id, dep, "record") === undefined);
      let task = open.find((t) => ledger.completedSteps(id, t.id).length > 0) ?? null;
      if (!task) {
        const history = night.tasks
          .filter((t) => ledger.step(id, t.id, "record") !== undefined)
          .map((t) => ({ estimated: t.estimatedTokens, actual: ledger.spent(id, t.id).tokens }));
        task = nextTask(open.filter((t) => !waiting(t)), ledger.budget(id), ledger.spent(id).tokens, history);
        if (!task && open.length > 0) {
          const answer = await awaitTopup({ config, options, ledger, night, open, history, log });
          if (answer === "stop") return "stopped";
          if (answer === "granted") continue;
        }
      }
      if (!task) {
        if (open.length > 0) log("planner", `${open.length} task(s) do not fit in the remaining budget; stopping`);
        break;
      }
      const blocker = (task.dependsOn ?? []).find((dep) => ledger.step<Outcome>(id, dep, "record")?.status !== "done");
      let outcome: Outcome;
      if (blocker) {
        const reason = `skipped: dependency ${blocker} did not finish`;
        log("daemon", `${task.id}: ${reason}`);
        ledger.event(id, "skipped", `${task.id}: ${reason}`);
        outcome = await ledger.once(id, task.id, "record", async (): Promise<Outcome> => ({ status: "needs_you", reason }));
      } else {
        outcome = await runTask({ config, policy, ledger, log, night, task });
      }
      log("reporter", `${task.id}: ${outcome.status}`);
      if (outcome.status === "tripwire") {
        status = "tripwire";
        ledger.event(id, "tripwire", `${task.id} hit a tripwire; the night was stopped`);
        break;
      }
    }

    const report = ledger.report(night, status);
    const file = join(reportDir(config, night), "report.md");
    writeFileSync(file, renderReport(report));
    ledger.setNightStatus(id, status);
    log("reporter", `morning report written to ${file}`);
    const done = report.tasks.filter((t) => t.outcome?.status === "done").length;
    await notify(`Night ${id} ${status}: ${done} of ${night.tasks.length} tasks done.`);
    return status;
  } finally {
    await awake?.release();
    ledger.close();
    release();
  }
}
