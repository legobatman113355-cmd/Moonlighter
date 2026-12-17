import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface LockOptions {
  /** A lock nobody has touched for this long is abandoned, whatever its pid says. */
  staleMs?: number;
  /** How often the owner touches the lock to show it is still running. */
  heartbeatMs?: number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function ageMs(file: string): number | null {
  try {
    return Date.now() - statSync(file).mtimeMs;
  } catch {
    return null; // Released while we looked.
  }
}

/**
 * Omega checkpoints do not stop two processes resuming the same run, so only one daemon may hold
 * this lock.
 *
 * A pid alone cannot tell a running owner from a dead one: the operating system reuses pids, most
 * of all after a reboot or power cut, which is exactly when a night has to resume. So the owner also
 * touches the file every few seconds. A lock whose pid is dead, or that nobody has touched lately,
 * is taken over. When the pid looks alive but the lock is still fresh, we wait up to `staleMs`
 * to see whether it keeps being touched before refusing. Returns the release function.
 */
export async function acquireLock(file: string, options: LockOptions = {}): Promise<() => void> {
  const staleMs = options.staleMs ?? 15_000;
  const heartbeatMs = options.heartbeatMs ?? 3_000;
  mkdirSync(dirname(file), { recursive: true });
  const giveUpAt = Date.now() + staleMs + heartbeatMs;

  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      const beat = setInterval(() => {
        try {
          const now = new Date();
          utimesSync(file, now, now);
        } catch {
          // The lock was removed under us. The next night will notice; nothing to do here.
        }
      }, heartbeatMs);
      beat.unref();
      return () => {
        clearInterval(beat);
        // Only remove a lock that is still ours.
        if (readOwner(file) === process.pid) rmSync(file, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const owner = readOwner(file);
    const age = ageMs(file);
    if (age === null) continue;
    if (owner === null || !alive(owner) || age > staleMs) {
      rmSync(file, { force: true });
      continue;
    }
    if (Date.now() >= giveUpAt) throw new Error(`another Moonlighter night is running (pid ${owner})`);
    await sleep(Math.min(500, Math.max(10, heartbeatMs)));
  }
}

function readOwner(file: string): number | null {
  try {
    const pid = Number(readFileSync(file, "utf8"));
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}
