import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-config-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

let count = 0;
function load(raw: Record<string, unknown> | string) {
  const file = join(root, `c${count++}.yaml`);
  writeFileSync(file, typeof raw === "string" ? raw : JSON.stringify(raw));
  return loadConfig(file);
}

describe("loadConfig", () => {
  it("fills in defaults", () => {
    const config = load({ repo: "r", test_command: "npm test" });
    expect(config).toMatchObject({
      repo: resolve(root, "r"),
      baseBranch: "main",
      stateDir: resolve(homedir(), ".moonlighter"),
      runsDir: resolve(root, "runs"),
      guardrailsFile: resolve(root, "guardrails.yaml"),
      goalsFile: null,
      setupCommand: null,
      testCommand: "npm test",
      tirionCommand: ["tirion"],
      taskTimeoutMinutes: 30,
      providerRetries: 5,
      providerBackoffSeconds: 60,
      budgetTokens: 2_000_000,
      maxTasks: 25,
      publish: false,
      awake: true,
      requireAwake: false,
      minBatteryPercent: 20,
      topupWaitMinutes: 30,
      maxTopupTokens: 1_000_000,
      sonar: { url: "https://sonarcloud.io", projectKey: null, gateTimeoutMinutes: 15 },
      api: { enabled: false, host: "127.0.0.1", port: 8787 },
      cloud: { enabled: false, syncSeconds: 4 },
      build: { repairRounds: 3, approveBefore: [], approvalDefault: "stop", approvalWaitMinutes: 30, maxConsecutiveFailures: 3 },
    });
  });

  it("reads the cloud section", () => {
    expect(load({ repo: "r", test_command: "t", cloud: { enabled: true, sync_seconds: 10 } }).cloud).toEqual({ enabled: true, syncSeconds: 10 });
    expect(load({ repo: "r", test_command: "t", cloud: { sync_seconds: 2 } }).cloud).toEqual({ enabled: false, syncSeconds: 2 });
    expect(load({ repo: "r", test_command: "t", cloud: { enabled: "yes", sync_seconds: 300 } }).cloud).toEqual({ enabled: false, syncSeconds: 300 });
  });

  it("treats an empty sync_seconds as the default", () => {
    expect(load({ repo: "r", test_command: "t", cloud: { sync_seconds: null } }).cloud.syncSeconds).toBe(4);
  });

  it.each([1, 1.99, 301, 0, -4, "4"])("rejects cloud.sync_seconds %s", (value) => {
    expect(() => load({ repo: "r", test_command: "t", cloud: { sync_seconds: value } })).toThrow('"cloud.sync_seconds" must be a number from 2 to 300');
  });

  it("reads the api section", () => {
    const config = load({ repo: "r", test_command: "t", api: { enabled: true, host: "100.64.0.1", port: 9000 } });
    expect(config.api).toEqual({ enabled: true, host: "100.64.0.1", port: 9000 });
    expect(load({ repo: "r", test_command: "t", api: { enabled: "yes" } }).api.enabled).toBe(false);
  });

  it.each([0, 65536, -1, 1.5, "80"])("rejects api port %s", (port) => {
    expect(() => load({ repo: "r", test_command: "t", api: { port } })).toThrow('"api.port" must be a whole number from 1 to 65535');
  });

  it("rejects an empty api host", () => {
    expect(() => load({ repo: "r", test_command: "t", api: { host: "" } })).toThrow('"api.host" must be');
  });

  it("reads require_awake: true", () => {
    expect(load("repo: r\ntest_command: t\nrequire_awake: true\n").requireAwake).toBe(true);
  });

  it("keeps require_awake off unless it is exactly true", () => {
    expect(load({ repo: "r", test_command: "t", require_awake: "yes" }).requireAwake).toBe(false);
  });

  it("reads every override", () => {
    const config = load({
      repo: "r", test_command: "t", base_branch: "dev", setup_command: "s", tirion_command: ["a", "b"],
      task_timeout_minutes: 5, budget_tokens: 9, max_tasks: 2, publish: true,
      awake: false, min_battery_percent: 35, topup_wait_minutes: 0, max_topup_tokens: 500, goals: "~/g.yaml",
      sonar: { url: "https://sonar.example///", project_key: "k", gate_timeout_minutes: 3 },
    });
    expect(config).toMatchObject({
      baseBranch: "dev", setupCommand: "s", tirionCommand: ["a", "b"], taskTimeoutMinutes: 5,
      budgetTokens: 9, maxTasks: 2, publish: true, awake: false, minBatteryPercent: 35,
      topupWaitMinutes: 0, maxTopupTokens: 500,
      goalsFile: resolve(homedir(), "g.yaml"),
      sonar: { url: "https://sonar.example", projectKey: "k", gateTimeoutMinutes: 3 },
    });
  });

  it("rejects negative or non-numeric top-up settings", () => {
    expect(() => load({ repo: "r", test_command: "t", topup_wait_minutes: -1 })).toThrow('"topup_wait_minutes" must be a number');
    expect(() => load({ repo: "r", test_command: "t", max_topup_tokens: "lots" })).toThrow('"max_topup_tokens" must be a number');
  });

  it("expands a leading ~ only", () => {
    expect(load({ repo: "~", test_command: "t" }).repo).toBe(resolve(homedir()));
    expect(load({ repo: "~/x", test_command: "t" }).repo).toBe(resolve(homedir(), "x"));
    expect(load({ repo: "~\\y", test_command: "t" }).repo).toBe(resolve(homedir(), "y"));
    expect(load({ repo: "~other", test_command: "t" }).repo).toBe(resolve(root, "~other"));
    expect(load({ repo: "a/~", test_command: "t" }).repo).toBe(resolve(root, "a/~"));
  });

  it("requires repo and test_command", () => {
    expect(() => load({ test_command: "t" })).toThrow('"repo" is required');
    expect(() => load({ repo: "r", test_command: "" })).toThrow('"test_command" is required');
    expect(() => load("")).toThrow("is required");
  });
});

describe("loadConfig build section", () => {
  const base = { repo: "r", test_command: "t" };

  it("reads every build setting", () => {
    const config = load({
      ...base,
      build: {
        repair_rounds: 5, approve_before: ["render", " vercel "], approval_default: "proceed",
        approval_wait_minutes: 0, max_consecutive_failures: 1,
      },
    });
    expect(config.build).toEqual({
      repairRounds: 5, approveBefore: ["render", "vercel"], approvalDefault: "proceed",
      approvalWaitMinutes: 0, maxConsecutiveFailures: 1,
    });
  });

  it("keeps the defaults for an empty build section", () => {
    expect(load({ ...base, build: {} }).build.repairRounds).toBe(3);
    expect(load({ ...base, build: null }).build.approvalDefault).toBe("stop");
  });

  it.each([0, 6, 1.5, "3", -1])("rejects build.repair_rounds %s", (value) => {
    expect(() => load({ ...base, build: { repair_rounds: value } })).toThrow('"build.repair_rounds" must be a whole number from 1 to 5');
  });

  it.each(["render", [""], [3]])("rejects build.approve_before %j", (value) => {
    expect(() => load({ ...base, build: { approve_before: value } })).toThrow('"build.approve_before" must be a list of stage names');
  });

  it.each(["maybe", true, 1])("rejects build.approval_default %j", (value) => {
    expect(() => load({ ...base, build: { approval_default: value } })).toThrow('"build.approval_default" must be "proceed" or "stop"');
  });

  it.each([-1, "soon"])("rejects build.approval_wait_minutes %j", (value) => {
    expect(() => load({ ...base, build: { approval_wait_minutes: value } })).toThrow('"build.approval_wait_minutes" must be a number');
  });

  it.each([0, 2.5, "3"])("rejects build.max_consecutive_failures %j", (value) => {
    expect(() => load({ ...base, build: { max_consecutive_failures: value } })).toThrow('"build.max_consecutive_failures" must be a whole number');
  });

  it.each([5, [1]])("rejects a build section that is not a mapping %j", (value) => {
    expect(() => load({ ...base, build: value })).toThrow('"build" must be a mapping');
  });
});
