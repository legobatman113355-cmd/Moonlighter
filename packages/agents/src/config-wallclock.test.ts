import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_MILESTONE_WALL_CLOCK_MINUTES, loadConfig, milestoneWallClockMinutes } from "./config.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-wallclock-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

let count = 0;
function load(build: Record<string, unknown> | undefined) {
  const file = join(root, `c${count++}.yaml`);
  writeFileSync(file, JSON.stringify({ repo: "r", test_command: "npm test", ...(build === undefined ? {} : { build }) }));
  return loadConfig(file);
}

describe("build.milestone_wall_clock_minutes", () => {
  it("defaults to 90 minutes when the config does not set it", () => {
    expect(DEFAULT_MILESTONE_WALL_CLOCK_MINUTES).toBe(90);
    expect(milestoneWallClockMinutes(load(undefined).build)).toBe(90);
    expect(milestoneWallClockMinutes(load({ repair_rounds: 2 }).build)).toBe(90);
  });

  it("reads a value from the config", () => {
    expect(milestoneWallClockMinutes(load({ milestone_wall_clock_minutes: 45 }).build)).toBe(45);
    expect(milestoneWallClockMinutes(load({ milestone_wall_clock_minutes: 0.5 }).build)).toBe(0.5);
  });

  it("refuses zero, negative, text and boolean values", () => {
    for (const bad of [0, -5, "90", true]) {
      expect(() => load({ milestone_wall_clock_minutes: bad })).toThrow(/milestone_wall_clock_minutes/);
    }
  });
});
