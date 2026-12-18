import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { restoreStale, type Runner } from "@moonlighter/awake";

export const STOP_FLAG = "stop-requested";
const LOCK_FILE = "daemon.lock";
/** A lock untouched for this long is abandoned (the owner touches it every few seconds). */
const LOCK_FRESH_MS = 15_000;

export function stopFlagPath(stateDir: string): string {
  return join(stateDir, STOP_FLAG);
}

/** True when the daemon asked to stop; the flag is consumed. */
export function takeStopRequest(stateDir: string): boolean {
  const file = stopFlagPath(stateDir);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

/** A daemon is running when its lock exists, is being touched, and its pid is alive. */
export function daemonRunning(stateDir: string): boolean {
  const lock = join(stateDir, LOCK_FILE);
  try {
    const pid = Number(readFileSync(lock, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (Date.now() - statSync(lock).mtimeMs > LOCK_FRESH_MS) return false;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Asks the running daemon to stop between tasks. Does not wait. */
export function writeStopRequest(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(stopFlagPath(stateDir), new Date().toISOString());
}

export interface StopOptions {
  /** How long to wait for the daemon to go away. Default 60 seconds. */
  waitMs?: number;
  pollMs?: number;
  runner?: Runner;
}

export interface StopResult {
  result: "stopped" | "timeout" | "no-daemon";
  /** Lines to print. */
  messages: string[];
}

/** Asks the running daemon to stop between tasks, or, if none runs, undoes any awake-mode leftovers. */
export async function requestStop(stateDir: string, options: StopOptions = {}): Promise<StopResult> {
  if (!daemonRunning(stateDir)) {
    rmSync(stopFlagPath(stateDir), { force: true });
    const notes = await restoreStale(stateDir, { runner: options.runner });
    return { result: "no-daemon", messages: ["No Moonlighter night is running.", ...notes] };
  }
  writeStopRequest(stateDir);
  const deadline = Date.now() + (options.waitMs ?? 60_000);
  while (Date.now() < deadline) {
    if (!existsSync(join(stateDir, LOCK_FILE))) {
      return { result: "stopped", messages: ["The night stopped. The next `moonlighter start` resumes it."] };
    }
    await sleep(options.pollMs ?? 500);
  }
  return {
    result: "timeout",
    messages: ["The daemon is still running: it stops after the task it is working on (the stop request stays in place)."],
  };
}
