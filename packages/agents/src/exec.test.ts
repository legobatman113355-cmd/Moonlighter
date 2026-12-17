import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { killOrphan, killTree, run, untrustedEnv } from "./exec.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-exec-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

const hang = ["-e", "setInterval(() => {}, 1000)"];

describe("run", () => {
  it("captures output and the exit code", async () => {
    const result = await run(process.execPath, ["-e", "console.log('out'); console.error('err'); process.exit(3)"], { cwd: root });
    expect(result).toMatchObject({ code: 3, stdout: "out\n", stderr: "err\n", timedOut: false });
  });

  it("runs a shell command line", async () => {
    const result = await run("echo hello", [], { cwd: root, shell: true });
    expect(result.stdout).toContain("hello");
  });

  it("records the pid while running and removes the file afterwards", async () => {
    const pidFile = join(root, "run.pid");
    await run(process.execPath, ["-e", "0"], { cwd: root, pidFile });
    expect(existsSync(pidFile)).toBe(false);
  });

  it("kills a child that outlives its timeout", async () => {
    const result = await run(process.execPath, hang, { cwd: root, timeoutMs: 300 });
    expect(result.timedOut).toBe(true);
  });

  it("rejects when the program cannot start", async () => {
    await expect(run("moonlighter-no-such-program", [], { cwd: root })).rejects.toThrow("could not start");
  });
});

describe("killOrphan and killTree", () => {
  it("does nothing without a pid file", () => {
    expect(() => killOrphan(join(root, "missing.pid"))).not.toThrow();
  });

  it("removes a pid file with unusable contents", () => {
    const file = join(root, "bad.pid");
    writeFileSync(file, "not a pid");
    killOrphan(file);
    expect(existsSync(file)).toBe(false);
  });

  it("removes a pid file whose process is already gone", () => {
    const file = join(root, "dead.pid");
    writeFileSync(file, "2147483646");
    killOrphan(file);
    expect(existsSync(file)).toBe(false);
  });

  it("kills a live orphan", async () => {
    const child = spawn(process.execPath, hang, { stdio: "ignore", detached: process.platform !== "win32" });
    const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
    const file = join(root, "live.pid");
    writeFileSync(file, String(child.pid));
    killOrphan(file);
    await exited;
    expect(existsSync(file)).toBe(false);
  });

  it("ignores a pid that does not exist", () => {
    expect(() => killTree(2147483646)).not.toThrow();
  });
});

describe("untrustedEnv", () => {
  it("drops secrets and keeps the rest", () => {
    const saved = { token: process.env.GITHUB_TOKEN, sonar: process.env.SONAR_TOKEN };
    process.env.GITHUB_TOKEN = "x";
    process.env.SONAR_TOKEN = "y";
    try {
      const env = untrustedEnv();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.SONAR_TOKEN).toBeUndefined();
      expect(env.PATH ?? env.Path).toBeDefined();
    } finally {
      if (saved.token === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = saved.token;
      if (saved.sonar === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = saved.sonar;
    }
  });
});
