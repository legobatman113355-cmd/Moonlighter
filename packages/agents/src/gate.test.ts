import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "./config.ts";

const mocks = vi.hoisted(() => ({ run: vi.fn(), git: vi.fn(async () => "") }));
vi.mock("./exec.ts", () => ({ run: mocks.run }));
vi.mock("./git.ts", () => ({ git: mocks.git }));

import { sonarGate } from "./gate.ts";

const task = { title: "Fix it", branch: "moonlighter/n1/t1", sha: "abc" };
const config = (over: Record<string, unknown> = {}, sonar: Record<string, unknown> = {}) =>
  ({
    repo: "/repo", baseBranch: "main", publish: true,
    sonar: { url: "https://sonar.test", projectKey: "proj", gateTimeoutMinutes: 1, ...sonar },
    ...over,
  }) as unknown as Config;

const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false });

/** Answers `gh pr list` with `existing` and `gh pr create` with a PR url. */
function gh(existing: unknown[]) {
  mocks.run.mockImplementation(async (_cmd: string, args: string[]) => {
    if (args[1] === "list") return ok(JSON.stringify(existing));
    if (args[1] === "create") return ok("https://github.com/o/r/pull/7\n");
    return ok("");
  });
}

/** `shas` is the commit SonarQube reports on each poll; the last one repeats. `status` is the gate result. */
function sonar(shas: string[], status: string) {
  let polls = 0;
  vi.stubGlobal("fetch", async (input: string) => {
    const path = new URL(input).pathname;
    if (path === "/api/project_pull_requests/list") {
      const sha = shas[Math.min(polls++, shas.length - 1)];
      return Response.json({ pullRequests: [{ key: "7", commit: { sha } }] });
    }
    return Response.json({ projectStatus: { status } });
  });
}

beforeEach(() => {
  mocks.run.mockReset();
  mocks.git.mockClear();
  delete process.env.SONAR_TOKEN;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("sonarGate", () => {
  it("does nothing when publishing is off", async () => {
    expect(await sonarGate(config({ publish: false }), task)).toMatchObject({ status: "not_run" });
    expect(mocks.git).not.toHaveBeenCalled();
  });

  it("does nothing without a sonar project key", async () => {
    expect(await sonarGate(config({}, { projectKey: null }), task)).toMatchObject({ status: "not_run" });
  });

  it("refuses to push a branch that is not a moonlighter branch", async () => {
    await expect(sonarGate(config(), { ...task, branch: "main" })).rejects.toThrow("no_push_to_main");
    expect(mocks.git).not.toHaveBeenCalled();
  });

  it("reuses an open PR and marks it ready when the gate passes", async () => {
    gh([{ number: 7, url: "https://github.com/o/r/pull/7" }]);
    sonar(["abc"], "OK");
    process.env.SONAR_TOKEN = "t";
    expect(await sonarGate(config(), task)).toEqual({ status: "passed", pr: 7, url: "https://github.com/o/r/pull/7" });
    expect(mocks.git).toHaveBeenCalledWith("/repo", "push", "origin", "abc:refs/heads/moonlighter/n1/t1");
    expect(mocks.run.mock.calls.map((c) => c[1][1])).toEqual(["list", "ready"]);
  });

  it("opens a draft PR and leaves it a draft when the gate fails", async () => {
    gh([]);
    sonar(["abc"], "ERROR");
    expect(await sonarGate(config(), task)).toEqual({ status: "failed", pr: 7, url: "https://github.com/o/r/pull/7" });
    expect(mocks.run.mock.calls.map((c) => c[1][1])).toEqual(["list", "create"]);
  });

  it("waits until SonarQube has analysed the pushed commit", async () => {
    vi.useFakeTimers();
    gh([{ number: 7, url: "u" }]);
    sonar(["old", "abc"], "OK");
    const result = sonarGate(config(), task);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toMatchObject({ status: "passed", pr: 7 });
  });

  it("times out when the commit is never analysed", async () => {
    vi.useFakeTimers();
    gh([{ number: 7, url: "u" }]);
    sonar(["old"], "OK");
    const result = sonarGate(config(), task);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await result).toEqual({ status: "timed_out", pr: 7, url: "u" });
  });

  it("keeps polling while SonarQube errors", async () => {
    vi.useFakeTimers();
    gh([{ number: 7, url: "u" }]);
    vi.stubGlobal("fetch", async () => new Response("", { status: 500 }));
    const result = sonarGate(config(), task);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await result).toMatchObject({ status: "timed_out" });
  });

  it("reports a failing gh call", async () => {
    mocks.run.mockResolvedValue({ code: 1, stdout: "", stderr: "no auth\n", timedOut: false });
    await expect(sonarGate(config(), task)).rejects.toThrow("gh pr list failed: no auth");
  });
});
