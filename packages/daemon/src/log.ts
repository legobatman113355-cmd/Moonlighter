import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type Log = (agent: string, message: string) => void;

/** Human-readable, timestamped, and appended synchronously so a kill loses nothing already logged. */
export function fileLog(dir: string): Log {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "night.log");
  return (agent, message) => {
    const line = `${new Date().toISOString()}  ${agent.padEnd(10)}  ${message}`;
    appendFileSync(file, `${line}\n`);
    console.log(line);
  };
}
