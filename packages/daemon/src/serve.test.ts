import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Config, Task } from "@moonlighter/agents";
import { postToInbox, takeInbox } from "./inbox.ts";
import { Ledger } from "./ledger.ts";
import { ledgerPath, type NightOptions, type NightStatus } from "./night.ts";
import { runServe } from "./serve.ts";
import { writeStopRequest } from "./stop.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-serve-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

let n = 0;
function makeConfig(): Config {
  const stateDir = join(root, `s${n++}`);
  mkdirSync(stateDir, { recursive: true });
  return { stateDir, runsDir: join(root, "runs") } as Config;
}

const say = (config: Config, text: string) => postToInbox(config.stateDir, { type: "task", text, at: "now" });
const quiet = () => undefined;

type Fake = (config: Config, options: NightOptions) => Promise<NightStatus>;

describe("runServe", () => {
  it("runs queued prompts one after another, in order, then stops on a stop request", async () => {
    const config = makeConfig();
    say(config, "first");
    say(config, "second");
    const seen: string[] = [];
    let running = 0;
    const runNight: Fake = async (_c, options) => {
      expect(++running).toBe(1);
      const tasks = await options.plan();
      expect(tasks).toHaveLength(1);
      seen.push(tasks[0]!.prompt.split("\n")[0]!);
      await new Promise((r) => setTimeout(r, 20));
      running--;
      if (seen.length === 2) writeStopRequest(config.stateDir);
      return "finished";
    };
    await runServe(config, { pollMs: 10, runNight, log: quiet });
    expect(seen).toEqual(["first", "second"]);
  });

  it("leaves prompts queued while another daemon holds the lock, and runs them once it is free", async () => {
    const config = makeConfig();
    const lock = join(config.stateDir, "daemon.lock");
    writeFileSync(lock, String(process.pid));
    say(config, "wait for me");
    const logs: string[] = [];
    const seen: string[] = [];
    const controller = new AbortController();
    const runNight: Fake = async (_c, options) => {
      seen.push((await options.plan())[0]!.title);
      controller.abort();
      return "finished";
    };
    const done = runServe(config, { pollMs: 10, runNight, signal: controller.signal, log: (_w, m) => logs.push(m) });
    await new Promise((r) => setTimeout(r, 80));
    expect(seen).toEqual([]);
    expect(logs.filter((l) => l.includes("a night is running; prompts wait until it ends"))).toHaveLength(1);
    rmSync(lock);
    await done;
    expect(seen).toEqual(["wait for me"]);
  });

  it("treats a lock nobody touches any more as free", async () => {
    const config = makeConfig();
    const lock = join(config.stateDir, "daemon.lock");
    writeFileSync(lock, String(process.pid));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    say(config, "go");
    const controller = new AbortController();
    const seen: string[] = [];
    await runServe(config, {
      pollMs: 10,
      signal: controller.signal,
      log: quiet,
      runNight: async (_c, options) => {
        seen.push((await options.plan())[0]!.title);
        controller.abort();
        return "finished";
      },
    });
    expect(seen).toEqual(["go"]);
  });

  it("keeps going after a failing session", async () => {
    const config = makeConfig();
    say(config, "bad");
    say(config, "good");
    const logs: string[] = [];
    const seen: string[] = [];
    const runNight: Fake = async (_c, options) => {
      const title = (await options.plan())[0]!.title;
      seen.push(title);
      if (title === "bad") throw new Error("boom");
      writeStopRequest(config.stateDir);
      return "finished";
    };
    await runServe(config, { pollMs: 10, runNight, log: (_w, m) => logs.push(m) });
    expect(seen).toEqual(["bad", "good"]);
    expect(logs.some((l) => l.includes("prompt failed: boom"))).toBe(true);
  });

  it("logs an invalid queued prompt and carries on", async () => {
    const config = makeConfig();
    postToInbox(config.stateDir, { type: "task", text: "   ", at: "now" });
    say(config, "fine");
    const logs: string[] = [];
    const seen: string[] = [];
    await runServe(config, {
      pollMs: 10,
      log: (_w, m) => logs.push(m),
      runNight: async (_c, options) => {
        seen.push((await options.plan())[0]!.title);
        writeStopRequest(config.stateDir);
        return "finished";
      },
    });
    expect(seen).toEqual(["fine"]);
    expect(logs.some((l) => l.includes("prompt failed"))).toBe(true);
  });

  it("ends on a stop request while idle, logging that it waits once", async () => {
    const config = makeConfig();
    const logs: string[] = [];
    const done = runServe(config, { pollMs: 10, log: (_w, m) => logs.push(m), runNight: async () => "finished" });
    await new Promise((r) => setTimeout(r, 80));
    writeStopRequest(config.stateDir);
    await done;
    expect(logs.filter((l) => l === "waiting for prompts")).toHaveLength(1);
  });

  it("ends when the signal aborts, even before it starts", async () => {
    const config = makeConfig();
    say(config, "never");
    const controller = new AbortController();
    controller.abort();
    let called = false;
    await runServe(config, { signal: controller.signal, log: quiet, runNight: async () => ((called = true), "finished") });
    expect(called).toBe(false);
    expect(takeInbox(config.stateDir, ["task"])).toHaveLength(1);
  });

  it("puts unstarted prompts back when a session is stopped", async () => {
    const config = makeConfig();
    say(config, "one");
    say(config, "two");
    let calls = 0;
    await runServe(config, { pollMs: 10, log: quiet, runNight: async () => (calls++, "stopped") });
    expect(calls).toBe(1);
    expect(takeInbox(config.stateDir, ["task"]).map((m) => m.text)).toEqual(["two"]);
  });

  it("resumes an interrupted night first, with a plan that is never used", async () => {
    const config = makeConfig();
    const ledger = new Ledger(ledgerPath(config));
    const task = { id: "prompt-aaaaaaaa", kind: "custom", title: "old", risk: "low", path: ".", prompt: "p", value: 1, estimatedTokens: 1 } as Task;
    ledger.createNight({ id: "old1", startedAt: new Date().toISOString(), budgetTokens: 100, tasks: [task] });
    ledger.close();
    say(config, "new one");
    const order: string[] = [];
    const runNight: Fake = async (c, options) => {
      const resumed = order.length === 0;
      if (resumed) {
        await expect(options.plan()).rejects.toThrow("resuming");
        const l = new Ledger(ledgerPath(c));
        l.setNightStatus("old1", "finished");
        l.close();
      } else {
        writeStopRequest(c.stateDir);
      }
      order.push(resumed ? "resume" : (await options.plan().catch(() => [task]))[0]!.title);
      return "finished";
    };
    await runServe(config, { pollMs: 10, runNight, log: quiet });
    expect(order).toEqual(["resume", "new one"]);
  });

  it("stops after an interrupted night is stopped", async () => {
    const config = makeConfig();
    const ledger = new Ledger(ledgerPath(config));
    ledger.createNight({ id: "old2", startedAt: new Date().toISOString(), budgetTokens: 100, tasks: [] });
    ledger.close();
    let calls = 0;
    await runServe(config, { pollMs: 10, log: quiet, runNight: async () => (calls++, "stopped") });
    expect(calls).toBe(1);
  });

  it("logs a failing resume and retries later", async () => {
    const config = makeConfig();
    const ledger = new Ledger(ledgerPath(config));
    ledger.createNight({ id: "old3", startedAt: new Date().toISOString(), budgetTokens: 100, tasks: [] });
    ledger.close();
    const logs: string[] = [];
    let calls = 0;
    await runServe(config, {
      pollMs: 5,
      log: (_w, m) => logs.push(m),
      runNight: async () => {
        if (++calls === 1) throw new Error("disk");
        return "stopped";
      },
    });
    expect(calls).toBe(2);
    expect(logs.some((l) => l.includes("failed: disk"))).toBe(true);
  });
});
