#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import qrcode from "qrcode-terminal";
import { createPairingToken, createServer, describeDevices, listDevices, pairingUrl, revokeDevice, type PhoneServer } from "@moonlighter/api";
import { describeGoals, git, loadConfig, type Config, type Outcome, type Task } from "@moonlighter/agents";
import { readPlanFile } from "@moonlighter/builder";
import {
  Ledger,
  describeSessions,
  goalStatuses,
  ledgerPath,
  listSessions,
  planFromSonar,
  planWithGoals,
  postToInbox,
  reportDir,
  requestStop,
  requestTopup,
  runNight,
  runServe,
  UnattendedError,
} from "@moonlighter/daemon";
import { CloudBridge } from "../../cloud/src/bridge.ts";
import { SupabaseClient } from "../../cloud/src/client.ts";
import { buildCommand, buildStart } from "./build-command.ts";
import { checkPrompt, childArgs, cloudWiring } from "./helpers.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const HELP = `moonlighter: a night crew for your tech debt

  moonlighter start [--tasks file.json] [--pull-the-plug <minutes>]
      Run a night under a supervisor that restarts it if it dies.
      An unfinished night is resumed automatically.
  moonlighter serve
      Wait for prompts and run each as its own session (one task, the full workflow). Supervised
      like 'start'; also serves the phone API and the cloud sync when they are enabled.
  moonlighter task "<prompt>"
      Queue a prompt for a running 'moonlighter serve' (at most 2000 characters).
  moonlighter sessions [--json]
      List nights and prompt sessions, newest first.
  moonlighter stop
      Stop the running night after its current task (waits up to 60s) and restore the
      machine's power settings. The next start resumes the night.
  moonlighter topup <tokens> [--force]
      Approve extra tokens for the running night after it dropped tasks for lack of budget.
      Refused when no night is running unless --force is given.
  moonlighter pair
      Show a QR code and link (valid 5 minutes, single use) that pairs a phone with the phone API.
      The API runs inside 'moonlighter start' when api.enabled is true in the config.
  moonlighter devices [--revoke <name>]
      List the paired phones, or remove one.
  moonlighter plan      Show the tasks a new night would get from SonarQube.
  moonlighter goals     Show how far each goal in goals.yaml is, the tasks that serve it and
                        whether they fit the token budget.
  moonlighter morning   Print the latest morning report.
  moonlighter undo <task-id>
      Delete the local branch a finished task produced.
  moonlighter build lint|preview <plan-file> [--budget <tokens>]
      Check a build plan (exit 1 on any error) or show its milestones in order. Needs no config.
  moonlighter build start <plan-file> [--deploy] [--allow-sleep] [--pull-the-plug <minutes>]
      Refuses to start when sleep protection cannot be confirmed, unless --allow-sleep is given.
      Prints a pre-flight summary first. Build the project in the plan: its milestones, then the local integration, then (with
      --deploy) the deploy. Needs the build guardrail profile. Writes build-report.md next to the
      night's report. Exit 0 all done, 1 something needs you, 2 stopped, 3 tripwire.

  --config <file>   Config file (default: moonlighter.yaml)`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: "moonlighter.yaml" },
    tasks: { type: "string" },
    "pull-the-plug": { type: "string" },
    force: { type: "boolean", default: false },
    deploy: { type: "boolean", default: false },
    "allow-sleep": { type: "boolean", default: false },
    revoke: { type: "string" },
    budget: { type: "string" },
    json: { type: "boolean", default: false },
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
      goals: file ? undefined : () => goalStatuses(config),
      plan: file ? async () => JSON.parse(readFileSync(file, "utf8")) as Task[] : () => planFromSonar(config),
      pullThePlugWithinMinutes: minutes,
    });
    return status === "tripwire" ? EXIT_TRIPWIRE : 0;
  } catch (error) {
    if (error instanceof UnattendedError) {
      for (const problem of error.problems) console.error(problem);
      console.error("moonlighter: require_awake is on, so the night was not started.");
      return EXIT_TRIPWIRE;
    }
    fail((error as Error).message);
  }
}

async function stop(config: Config): Promise<number> {
  const { result, messages } = await requestStop(config.stateDir);
  for (const message of messages) console.log(message);
  return result === "timeout" ? 1 : 0;
}

/** Starts the phone API in the supervisor, so it outlives a crash of the night. A failure is printed, never fatal. */
async function startApi(config: Config): Promise<PhoneServer | null> {
  if (!config.api.enabled) return null;
  const server = createServer({ stateDir: config.stateDir, ledgerPath: ledgerPath(config), host: config.api.host, port: config.api.port });
  try {
    const address = await server.listen();
    console.log(`Phone API listening on http://${address.host}:${address.port}`);
    return server;
  } catch (error) {
    console.error(`Phone API could not start: ${(error as Error).message}. The night runs without it.`);
    return null;
  }
}

function pair(config: Config): number {
  const { token, expiresAt } = createPairingToken(config.stateDir);
  const { url, warning } = pairingUrl(config.api.host, config.api.port, token);
  qrcode.generate(url, { small: true });
  console.log(url);
  console.log(`Open this on the phone within 5 minutes (until ${new Date(expiresAt).toLocaleTimeString()}). It works once.`);
  if (warning) console.error(`Warning: ${warning}`);
  if (!config.api.enabled) console.error("Note: api.enabled is false, so `moonlighter start` will not serve the phone API yet.");
  return 0;
}

function devices(config: Config): number {
  if (values.revoke !== undefined) {
    const removed = revokeDevice(config.stateDir, values.revoke);
    if (removed === 0) {
      console.error(`No paired device named "${values.revoke}".`);
      return 1;
    }
    console.log(`Revoked ${values.revoke}.`);
    return 0;
  }
  for (const line of describeDevices(listDevices(config.stateDir))) console.log(line);
  return 0;
}

/** Starts the cloud sync in the supervisor. Missing sign-in details or a failure are printed, never fatal. */
function startCloud(config: Config): CloudBridge | null {
  const wiring = cloudWiring(config.cloud);
  if (wiring.status === "off") return null;
  if (wiring.status === "missing") {
    console.error(`Cloud sync is enabled but these variables are missing or unusable: ${wiring.missing.join(", ")}. Continuing without it.`);
    return null;
  }
  try {
    const bridge = new CloudBridge({
      client: new SupabaseClient(wiring.credentials),
      stateDir: config.stateDir,
      ledgerPath: ledgerPath(config),
      intervalMs: config.cloud.syncSeconds * 1000,
      maxTopupTokens: config.maxTopupTokens,
      topupWaitMinutes: config.topupWaitMinutes,
      log: (who, message) => console.log(`${new Date().toISOString()}  ${who}  ${message}`),
    });
    bridge.start();
    return bridge;
  } catch (error) {
    console.error(`Cloud sync could not start: ${(error as Error).message}. Continuing without it.`);
    return null;
  }
}

async function supervise(config: Config): Promise<number> {
  const api = await startApi(config);
  const cloud = startCloud(config);
  try {
    return await superviseNight();
  } finally {
    await cloud?.stop().catch(() => undefined);
    await api?.close();
  }
}

async function serveLoop(config: Config): Promise<number> {
  const controller = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => controller.abort());
  try {
    await runServe(config, { signal: controller.signal });
    return 0;
  } catch (error) {
    fail((error as Error).message);
  }
}

function sessions(config: Config): number {
  if (!existsSync(ledgerPath(config))) {
    console.log(values.json ? "[]" : "No sessions yet.");
    return 0;
  }
  const ledger = new Ledger(ledgerPath(config), { readonly: true });
  try {
    const list = listSessions(ledger);
    if (values.json) console.log(JSON.stringify(list, null, 2));
    else for (const line of describeSessions(list)) console.log(line);
    return 0;
  } finally {
    ledger.close();
  }
}

async function superviseNight(): Promise<number> {
  const args = childArgs(process.argv.slice(2));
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

/** Reads a plan file after checking it is a .md file inside the current folder; exits with the reason if not. */
function readPlanFileOrFail(file: string): string {
  try {
    return readPlanFile(file);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

function build(subcommand: string | undefined, file: string | undefined): number {
  if (subcommand === undefined || file === undefined) fail("usage: moonlighter build lint|preview <plan-file> [--budget <tokens>]");
  const budget = values.budget === undefined ? undefined : Number(values.budget);
  if (budget !== undefined && !(budget > 0)) fail("--budget takes a number of tokens above 0");
  const { code, lines } = buildCommand(subcommand, readPlanFileOrFail(file), { budgetTokens: budget });
  for (const line of lines) console.log(line);
  return code;
}

async function buildStartCommand(config: Config, file: string | undefined): Promise<number> {
  if (file === undefined) fail("usage: moonlighter build start <plan-file> [--deploy] [--pull-the-plug <minutes>]");
  readPlanFileOrFail(file);
  const minutes = values["pull-the-plug"] === undefined ? undefined : Number(values["pull-the-plug"]);
  if (minutes !== undefined && !(minutes > 0)) fail("--pull-the-plug takes a number of minutes above 0");
  try {
    const result = await buildStart(config, {
      planFile: file,
      deploy: values.deploy === true,
      allowSleep: values["allow-sleep"] === true,
      ...(minutes === undefined ? {} : { pullThePlugMinutes: minutes }),
    });
    for (const line of result.lines) console.log(line);
    return result.code;
  } catch (error) {
    if (error instanceof UnattendedError) {
      for (const problem of error.problems) console.error(problem);
      console.error("moonlighter: require_awake is on, so the build was not started.");
      return EXIT_TRIPWIRE;
    }
    return fail((error as Error).message);
  }
}

async function main(): Promise<number> {
  const [command, argument, second] = positionals;
  if (values.help || !command) {
    console.log(HELP);
    return 0;
  }
  if (command === "build" && argument !== "start") return build(argument, second);
  let config: Config;
  try {
    config = loadConfig(values.config);
  } catch (error) {
    fail((error as Error).message);
  }
  if (command === "build") return buildStartCommand(config, second);
  if (command === "start" || command === "serve") return supervise(config);

  switch (command) {
    case "night":
      return night(config);
    case "serve-loop":
      return serveLoop(config);
    case "sessions":
      return sessions(config);
    case "task": {
      const checked = checkPrompt(argument);
      if (!checked.ok) fail(checked.message);
      postToInbox(config.stateDir, { type: "task", text: checked.text, at: new Date().toISOString() });
      console.log("Queued. A running 'moonlighter serve' will pick it up.");
      return 0;
    }
    case "stop":
      return stop(config);
    case "pair":
      return pair(config);
    case "devices":
      return devices(config);
    case "topup": {
      if (argument === undefined) fail("usage: moonlighter topup <tokens>");
      const result = requestTopup(config.stateDir, Number(argument), { force: values.force });
      (result.ok ? console.log : console.error)(result.message);
      return result.ok ? 0 : 1;
    }
    case "plan": {
      const tasks = await planFromSonar(config);
      for (const t of tasks) console.log(`${t.id}  ~${t.estimatedTokens.toLocaleString("en-US")} tokens  ${t.risk}  ${t.title}`);
      console.log(`${tasks.length} task(s); budget ${config.budgetTokens.toLocaleString("en-US")} tokens`);
      return 0;
    }
    case "goals": {
      const { tasks, goals } = await planWithGoals(config);
      console.log(describeGoals(goals, tasks, config.budgetTokens));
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
