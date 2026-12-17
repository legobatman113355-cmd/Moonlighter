import { randomBytes, randomInt } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { nextTask } from "@moonlighter/budget";
import {
  SonarClient,
  notify,
  planTasks,
  renderReport,
  type Config,
  type Outcome,
  type Task,
} from "@moonlighter/agents";
import { loadPolicy } from "@moonlighter/policy";
import { Ledger, type Night } from "./ledger.ts";
import { acquireLock } from "./lock.ts";
import { fileLog } from "./log.ts";
import { runTask } from "./task.ts";

export interface NightOptions {
  /** Supplies the tasks for a new night. Not called when an interrupted night is being resumed. */
  plan: () => Promise<Task[]>;
  /** Kill this process once, at a random moment within this many minutes. */
  pullThePlugWithinMinutes?: number;
}

export function ledgerPath(config: Config): string {
  return join(config.stateDir, "ledger.db");
}

export async function planFromSonar(config: Config): Promise<Task[]> {
  if (!config.sonar.projectKey) throw new Error("sonar.project_key is not set (or pass --tasks <file.json>)");
  const sonar = new SonarClient(config.sonar.url, config.sonar.projectKey, process.env.SONAR_TOKEN);
  const [issues, coverage] = await Promise.all([sonar.openIssues(), sonar.fileCoverage()]);
  return planTasks(issues, coverage, config.maxTasks);
}

export function reportDir(config: Config, night: Night): string {
  return join(config.runsDir, `${night.startedAt.slice(0, 10)}-${night.id}`);
}

export async function runNight(config: Config, options: NightOptions): Promise<"finished" | "tripwire"> {
  const policy = loadPolicy(config.guardrailsFile);
  const release = await acquireLock(join(config.stateDir, "daemon.lock"));
  const ledger = new Ledger(ledgerPath(config));
  try {
    let night = ledger.activeNight();
    const resuming = night !== null;
    if (!night) {
      night = {
        id: randomBytes(4).toString("hex"),
        startedAt: new Date().toISOString(),
        budgetTokens: config.budgetTokens,
        tasks: (await options.plan()).slice(0, config.maxTasks),
      };
      ledger.createNight(night);
      ledger.event(night.id, "night.start", `${night.tasks.length} tasks`);
    }
    const id = night.id;
    const log = fileLog(reportDir(config, night));
    log("daemon", resuming ? `night ${id}: restarted after an interruption` : `night ${id}: started with ${night.tasks.length} tasks`);
    if (resuming) ledger.event(id, "restart", "the daemon restarted and picked up the running night");

    const alreadyPulled = ledger.events(id).some((e) => e.kind === "pull-the-plug");
    if (options.pullThePlugWithinMinutes && !alreadyPulled) {
      const delay = randomInt(0, Math.max(1, Math.ceil(options.pullThePlugWithinMinutes * 60_000)));
      setTimeout(() => {
        log("daemon", "pull-the-plug test: killing this process now");
        ledger.event(id, "pull-the-plug", `daemon pid ${process.pid} sent itself SIGKILL`);
        process.kill(process.pid, "SIGKILL");
      }, delay).unref();
    }

    let status: "finished" | "tripwire" = "finished";
    for (;;) {
      const open = night.tasks.filter((t) => ledger.step(id, t.id, "record") === undefined);
      // A task that was interrupted mid-way is finished before anything new is started.
      let task = open.find((t) => ledger.completedSteps(id, t.id).length > 0) ?? null;
      if (!task) {
        const history = night.tasks
          .filter((t) => ledger.step(id, t.id, "record") !== undefined)
          .map((t) => ({ estimated: t.estimatedTokens, actual: ledger.spent(id, t.id).tokens }));
        task = nextTask(open, night.budgetTokens, ledger.spent(id).tokens, history);
      }
      if (!task) {
        if (open.length > 0) log("planner", `${open.length} task(s) do not fit in the remaining budget; stopping`);
        break;
      }
      const outcome: Outcome = await runTask({ config, policy, ledger, log, night, task });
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
    ledger.close();
    release();
  }
}
