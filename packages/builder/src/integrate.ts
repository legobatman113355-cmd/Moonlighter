import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { killOrphan, run, untrustedEnv } from "@moonlighter/agents";
import type { ExecResult } from "@moonlighter/agents";

export interface ServiceSpec {
  name: string;
  command: string;
  cwd: string;
  port?: number;
  healthPath?: string;
  env?: Record<string, string>;
}

export interface IntegrationSpec {
  services: ServiceSpec[];
  e2e?: { command: string; cwd: string; timeoutMs?: number };
  healthTimeoutMs?: number;
  repairRounds?: number;
  pidDir: string;
}

export interface IntegrationFailure {
  round: number;
  stage: "start" | "health" | "e2e";
  service?: string;
  output: string;
}

export interface IntegrationResult {
  ok: boolean;
  rounds: number;
  failures: IntegrationFailure[];
  ports: Record<string, number>;
}

export type RepairFn = (failure: { stage: string; service?: string; output: string }) => Promise<boolean>;

const DEFAULT_HEALTH_TIMEOUT_MS = 30000;
const DEFAULT_REPAIR_ROUNDS = 3;
const MAX_REPAIR_ROUNDS = 5;
const DEFAULT_E2E_TIMEOUT_MS = 120000;
const POLL_MS = 200;
const TAIL_CHARS = 2000;
const SECRET_SUFFIXES = ["_TOKEN", "_KEY", "_SECRET", "_PASSWORD"];
const MIN_SECRET_LENGTH = 8;

interface Running {
  service: ServiceSpec;
  pidFile: string;
  done: Promise<ExecResult>;
  exited: boolean;
}

type Stage = "start" | "health" | "e2e";

export function redactEnvValues(text: string, env: Record<string, string | undefined>): string {
  let result = text;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value.length < MIN_SECRET_LENGTH) continue;
    if (!SECRET_SUFFIXES.some((suffix) => key.endsWith(suffix))) continue;
    result = result.split(value).join("[redacted]");
  }
  return result;
}

export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("could not read the free port"));
        return;
      }
      server.close(() => resolvePort(address.port));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function tailOf(result: ExecResult, env: NodeJS.ProcessEnv): string {
  const text = `${result.stdout}${result.stderr}`;
  return redactEnvValues(text.slice(-TAIL_CHARS), env);
}

async function answers(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
    await response.arrayBuffer();
    return response.status < 500;
  } catch {
    return false;
  }
}

async function stopAll(running: Running[]): Promise<void> {
  for (const item of running) killOrphan(item.pidFile);
  await Promise.all(running.map((item) => item.done));
}

function serviceEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...untrustedEnv(), ...extra };
}

async function startService(
  service: ServiceSpec,
  port: number,
  urls: Record<string, string>,
  pidDir: string,
): Promise<Running> {
  const pidFile = join(pidDir, `${service.name}.pid`);
  const env = serviceEnv({ ...urls, ...service.env, PORT: String(port) });
  const command = service.command.split("{PORT}").join(String(port));
  const item: Running = {
    service,
    pidFile,
    exited: false,
    done: Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false }),
  };
  item.done = run(command, [], { cwd: service.cwd, env, shell: true, pidFile })
    .catch((error: unknown): ExecResult => ({
      code: 1,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      timedOut: false,
    }))
    .then((result) => {
      item.exited = true;
      return result;
    });
  return item;
}

async function waitHealthy(item: Running, port: number, timeoutMs: number): Promise<"ok" | "exited" | "timeout"> {
  const url = `http://127.0.0.1:${port}${item.service.healthPath ?? "/"}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (item.exited) return "exited";
    if (await answers(url)) return "ok";
    await sleep(POLL_MS);
  }
  return item.exited ? "exited" : "timeout";
}

function failure(round: number, stage: Stage, output: string, service?: string): IntegrationFailure {
  return service === undefined ? { round, stage, output } : { round, stage, service, output };
}

async function attempt(
  spec: IntegrationSpec,
  round: number,
  running: Running[],
  ports: Record<string, number>,
): Promise<IntegrationFailure | undefined> {
  const urls: Record<string, string> = {};
  const healthTimeout = spec.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  for (const service of spec.services) {
    const port = service.port ?? (await freePort());
    ports[service.name] = port;
    const item = await startService(service, port, urls, spec.pidDir);
    running.push(item);
    urls[`${service.name.toUpperCase()}_URL`] = `http://127.0.0.1:${port}`;
    const state = await waitHealthy(item, port, healthTimeout);
    if (state === "ok") continue;
    if (state === "timeout") {
      killOrphan(item.pidFile);
      const result = await item.done;
      return failure(round, "health", tailOf(result, process.env), service.name);
    }
    const result = await item.done;
    return failure(round, "start", tailOf(result, process.env), service.name);
  }
  if (!spec.e2e) return undefined;
  const pidFile = join(spec.pidDir, "e2e.pid");
  const env = serviceEnv(urls);
  const result = await run(spec.e2e.command, [], {
    cwd: spec.e2e.cwd,
    env,
    shell: true,
    timeoutMs: spec.e2e.timeoutMs ?? DEFAULT_E2E_TIMEOUT_MS,
    pidFile,
  }).catch((error: unknown): ExecResult => ({
    code: 1,
    stdout: "",
    stderr: error instanceof Error ? error.message : String(error),
    timedOut: false,
  }));
  if (result.code === 0) return undefined;
  return failure(round, "e2e", tailOf(result, env));
}

export async function runIntegration(spec: IntegrationSpec, repair: RepairFn): Promise<IntegrationResult> {
  const maxRepairs = Math.max(0, Math.min(spec.repairRounds ?? DEFAULT_REPAIR_ROUNDS, MAX_REPAIR_ROUNDS));
  mkdirSync(spec.pidDir, { recursive: true });
  const failures: IntegrationFailure[] = [];
  const ports: Record<string, number> = {};
  let round = 0;
  for (;;) {
    const running: Running[] = [];
    let found: IntegrationFailure | undefined;
    try {
      found = await attempt(spec, round, running, ports);
    } finally {
      await stopAll(running);
    }
    if (found === undefined) return { ok: true, rounds: round, failures, ports };
    failures.push(found);
    if (round >= maxRepairs) return { ok: false, rounds: round, failures, ports };
    const repaired = await repair({
      stage: found.stage,
      ...(found.service === undefined ? {} : { service: found.service }),
      output: found.output,
    });
    if (!repaired) return { ok: false, rounds: round, failures, ports };
    round += 1;
  }
}
