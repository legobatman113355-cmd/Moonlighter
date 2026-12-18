import { execFile, spawn } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a command to completion. Never rejects: a missing program is a non-zero code. */
export type Runner = (cmd: string, args: string[]) => Promise<RunResult>;

/** A long-lived child process we started and must stop again. */
export interface KeptProcess {
  kill(): void;
}

/** Starts a long-lived command. Resolves to null when it could not be started. */
export type Spawner = (cmd: string, args: string[]) => Promise<KeptProcess | null>;

export const realRunner: Runner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { encoding: "utf8", timeout: 30_000, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout, stderr });
      const code = typeof error.code === "number" ? error.code : 127; // 127: could not be started
      resolve({ code, stdout: stdout ?? "", stderr: stderr || error.message });
    });
  });

export const realSpawn: Spawner = (cmd, args) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
    child.once("error", () => resolve(null));
    child.once("spawn", () => {
      child.on("error", () => {});
      child.unref();
      resolve({ kill: () => void child.kill() });
    });
  });
