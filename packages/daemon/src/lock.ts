import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Omega checkpoints do not stop two processes resuming the same run, so only one daemon may hold
 * this lock. A lock left behind by a killed process is taken over. Returns the release function.
 */
export function acquireLock(file: string): () => void {
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      return () => rmSync(file, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = Number(readFileSync(file, "utf8"));
      if (owner > 0 && alive(owner)) throw new Error(`another Moonlighter night is running (pid ${owner})`);
      rmSync(file, { force: true });
    }
  }
  throw new Error(`could not acquire ${file}`);
}
