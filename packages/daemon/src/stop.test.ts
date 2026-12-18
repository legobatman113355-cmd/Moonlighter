import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { stateFile } from "@moonlighter/awake";
import { daemonRunning, requestStop, stopFlagPath, takeStopRequest } from "./stop.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-stop-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));
let n = 0;
const dir = () => {
  const d = join(root, `s${n++}`);
  mkdirSync(d);
  return d;
};

describe("takeStopRequest", () => {
  it("consumes the flag", () => {
    const d = dir();
    expect(takeStopRequest(d)).toBe(false);
    writeFileSync(stopFlagPath(d), "x");
    expect(takeStopRequest(d)).toBe(true);
    expect(existsSync(stopFlagPath(d))).toBe(false);
    expect(takeStopRequest(d)).toBe(false);
  });
});

describe("daemonRunning", () => {
  it("is true only for a fresh lock owned by a live pid", () => {
    const d = dir();
    expect(daemonRunning(d)).toBe(false);
    writeFileSync(join(d, "daemon.lock"), String(process.pid));
    expect(daemonRunning(d)).toBe(true);
    writeFileSync(join(d, "daemon.lock"), "2147483646");
    expect(daemonRunning(d)).toBe(false);
    writeFileSync(join(d, "daemon.lock"), "garbage");
    expect(daemonRunning(d)).toBe(false);
  });
});

describe("requestStop", () => {
  it("with no daemon, restores leftovers and says so", async () => {
    const d = dir();
    writeFileSync(stopFlagPath(d), "stale");
    writeFileSync(stateFile(d), JSON.stringify({ version: 1, platform: "darwin", lidAction: null, standbyIdle: null, pmset: "direct" }));
    const calls: string[] = [];
    const runner = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(" "));
      return { code: 0, stdout: "", stderr: "" };
    };
    const result = await requestStop(d, { runner });
    expect(result.result).toBe("no-daemon");
    expect(result.messages[0]).toContain("No Moonlighter night is running");
    expect(calls).toEqual(["pmset -a disablesleep 0"]);
    expect(existsSync(stateFile(d))).toBe(false);
    expect(existsSync(stopFlagPath(d))).toBe(false);
  });

  it("writes the flag and returns once the lock is gone", async () => {
    const d = dir();
    const lock = join(d, "daemon.lock");
    writeFileSync(lock, String(process.pid));
    const wait = requestStop(d, { pollMs: 10, waitMs: 5000 });
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(stopFlagPath(d))).toBe(true);
    rmSync(lock);
    expect((await wait).result).toBe("stopped");
  });

  it("times out and leaves the request in place while the daemon keeps running", async () => {
    const d = dir();
    writeFileSync(join(d, "daemon.lock"), String(process.pid));
    const result = await requestStop(d, { pollMs: 10, waitMs: 60 });
    expect(result.result).toBe("timeout");
    expect(existsSync(stopFlagPath(d))).toBe(true);
  });
});
