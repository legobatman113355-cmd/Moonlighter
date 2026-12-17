#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { git, loadConfig, type Config, type Outcome, type Task } from "@moonlighter/agents";
import { Ledger, ledgerPath, planFromSonar, reportDir, runNight } from "@moonlighter/daemon";

if (existsSync(".env")) process.loadEnvFile(".env");

const HELP = `moonlighter: a night crew for your tech debt

  moonlighter start [--tasks file.json] [--pull-the-plug <minutes>]
      Run a night under a supervisor that restarts it if it dies.
      An unfinished night is resumed automatically.
  moonlighter plan      Show the tasks a new night would get from SonarQube.
  moonlighter morning   Print the latest morning report.
  moonlighter undo <task-id>
      Delete the local branch a finished task produced.

  --config <file>   Config file (default: moonlighter.yaml)`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: "moonlighter.yaml" },
    tasks: { type: "string" },
    "pull-the-plug": { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

/** Exit codes the supervisor does not restart on. */
const EXIT_USAGE = 2;
const EXIT_TRIPWIRE = 3;
const MAX_RESTARTS = 20;

function fail(message: string): never {
  console.error(`moonlighter: ${message}`);
  process.exit(EXIT_USAGE);
}

async function night(config: Config): Promise<number> {
  const minutes = values["pull-the-plug"] === undefined ? undefined : Number(values["pull-the-plug"]);
  if (minutes !== undefined && !(minutes > 0)) fail("--pull-the-plug takes a number of minutes above 0");
  const file = values.tasks;
  try {
    const status = await runNight(config, {
      plan: file ? async () => JSON.parse(readFileSync(file, "utf8")) as Task[] : () => planFromSonar(config),
      pullThePlugWithinMinutes: minutes,
    });
    return status === "tripwire" ? EXIT_TRIPWIRE : 0;
  } catch (error) {
    fail((error as Error).message);
  }
}

async function supervise(): Promise<number> {
  const args = process.argv.slice(2).map((arg) => (arg === "start" ? "night" : arg));
  for (let restarts = 0; ; restarts++) {
    const code = await new Promise<number | null>((resolve) => {
      spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), ...args], {
        stdio: "inherit",
      }).once("exit", resolve);
    });
    if (code === 0 || code === EXIT_USAGE || code === EXIT_TRIPWIRE) return code;
    if (restarts >= MAX_RESTARTS) {
      console.error(`supervisor: the night died ${restarts + 1} times; giving up`);
      return 1;
    }
    console.error(`${new Date().toISOString()}  supervisor  the night died (exit ${code ?? "signal"}); restarting in 2s`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function main(): Promise<number> {
  const [command, argument] = positionals;
  if (values.help || !command) {
    console.log(HELP);
    return 0;
  }
  if (command === "start") return supervise();

  let config: Config;
  try {
    config = loadConfig(values.config);
  } catch (error) {
    fail((error as Error).message);
  }

  switch (command) {
    case "night":
      return night(config);
    case "plan": {
      const tasks = await planFromSonar(config);
      for (const t of tasks) console.log(`${t.id}  ~${t.estimatedTokens.toLocaleString("en-US")} tokens  ${t.risk}  ${t.title}`);
      console.log(`${tasks.length} task(s); budget ${config.budgetTokens.toLocaleString("en-US")} tokens`);
      return 0;
    }
    case "morning":
    case "undo": {
      if (!existsSync(ledgerPath(config))) fail("no night has run yet");
      const ledger = new Ledger(ledgerPath(config));
      try {
        const latest = ledger.latestNight();
        if (!latest) fail("no night has run yet");
        if (command === "morning") {
          const file = join(reportDir(config, latest), "report.md");
          if (!existsSync(file)) fail(`night ${latest.id} has not finished yet`);
          console.log(readFileSync(file, "utf8"));
          return 0;
        }
        if (!argument) fail("usage: moonlighter undo <task-id>");
        const outcome = ledger.step<Outcome>(latest.id, argument, "record");
        if (outcome?.status !== "done") fail(`task "${argument}" has no finished change in night ${latest.id}`);
        // Passing the recorded sha makes git refuse if someone has added commits to the branch since.
        await git(config.repo, "update-ref", "-d", `refs/heads/${outcome.branch}`, outcome.sha);
        ledger.event(latest.id, "undo", argument);
        console.log(`Deleted ${outcome.branch} (was ${outcome.sha}).`);
        if (outcome.gate.status !== "not_run") console.log(`Its pull request is still open: ${outcome.gate.url}`);
        return 0;
      } finally {
        ledger.close();
      }
    }
    default:
      fail(`unknown command "${command}"`);
  }
}

process.exitCode = await main();
