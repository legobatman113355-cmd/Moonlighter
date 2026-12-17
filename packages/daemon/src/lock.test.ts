import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { acquireLock } from "./lock.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-lock-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

// Generous margins: a loaded CI runner can delay a timer by hundreds of milliseconds.
const quick = { staleMs: 2000, heartbeatMs: 100 };
const longAgo = (file: string) => utimesSync(file, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));

describe("acquireLock", () => {
  it("writes our pid and removes the file on release", async () => {
    const file = join(root, "a", "daemon.lock");
    const release = await acquireLock(file, quick);
    expect(readFileSync(file, "utf8")).toBe(String(process.pid));
    release();
    expect(existsSync(file)).toBe(false);
  });

  it("refuses while the owner is alive and keeps touching the lock", async () => {
    const file = join(root, "b.lock");
    const release = await acquireLock(file, quick);
    await expect(acquireLock(file, quick)).rejects.toThrow(`another Moonlighter night is running (pid ${process.pid})`);
    release();
  });

  it("takes over a lock left by a dead process", async () => {
    const file = join(root, "c.lock");
    writeFileSync(file, "2147483646");
    const release = await acquireLock(file, quick);
    expect(readFileSync(file, "utf8")).toBe(String(process.pid));
    release();
  });

  it("takes over a lock whose pid was reused by an unrelated live process", async () => {
    const file = join(root, "reused.lock");
    writeFileSync(file, String(process.pid)); // A live pid, but nothing is touching the lock.
    longAgo(file);
    const release = await acquireLock(file, quick);
    expect(readFileSync(file, "utf8")).toBe(String(process.pid));
    release();
  });

  it("takes over a fresh-looking lock once it stops being touched while we wait", async () => {
    const file = join(root, "waiting.lock");
    writeFileSync(file, String(process.pid)); // Fresh now, but no heartbeat behind it.
    const release = await acquireLock(file, quick);
    release();
    expect(existsSync(file)).toBe(false);
  });

  it("treats unreadable contents as stale", async () => {
    const file = join(root, "d.lock");
    writeFileSync(file, "garbage");
    const release = await acquireLock(file, quick);
    expect(readFileSync(file, "utf8")).toBe(String(process.pid));
    release();
  });

  it("does not remove a lock that has since been taken by someone else", async () => {
    const file = join(root, "f.lock");
    const release = await acquireLock(file, quick);
    writeFileSync(file, "2147483646");
    release();
    expect(existsSync(file)).toBe(true);
  });

  it("rethrows errors other than an existing lock", async () => {
    const blocker = join(root, "e-file");
    writeFileSync(blocker, "x");
    await expect(acquireLock(join(blocker, "daemon.lock"), quick)).rejects.toThrow();
  });
});
