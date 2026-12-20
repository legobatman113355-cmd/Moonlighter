import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
  timeoutMs?: number;
  /** Records the child's pid here while it runs, so a restarted daemon can kill an orphan. */
  pidFile?: string;
}

export function killTree(pid: number): void {
  if (process.platform === "win32") {
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    spawnSync(taskkill, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** A SIGKILLed daemon leaves its child running. Stop it before the step is run again. */
export function killOrphan(pidFile: string): void {
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, "utf8"));
  if (Number.isInteger(pid) && pid > 0) killTree(pid);
  rmSync(pidFile, { force: true });
}

/** Environment for code we do not control (the worker, the target repo's tests). */
export function untrustedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "SONAR_TOKEN",
    "NTFY_TOPIC",
    "VAPID_PRIVATE_KEY",
    "SUPABASE_ACCESS_TOKEN",
    "RENDER_API_KEY",
    "VERCEL_TOKEN",
  ]) delete env[key];
  return env;
}

export function run(command: string, args: string[], options: ExecOptions): Promise<ExecResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: options.shell ?? false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    if (options.pidFile && child.pid) writeFileSync(options.pidFile, String(child.pid));
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          if (child.pid) killTree(child.pid);
        }, options.timeoutMs)
      : undefined;
    const finish = () => {
      clearTimeout(timer);
      if (options.pidFile) rmSync(options.pidFile, { force: true });
    };
    child.on("error", (error) => {
      finish();
      reject(new Error(`could not start ${command}: ${error.message}`));
    });
    child.on("close", (code) => {
      finish();
      resolvePromise({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}
