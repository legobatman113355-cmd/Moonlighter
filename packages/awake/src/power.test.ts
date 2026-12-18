import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseLinuxBattery, parseMacBattery, parseWindowsBattery, readPower, shouldPause } from "./power.ts";
import type { Runner } from "./runner.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-power-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

const NONE = { onBattery: false, percent: null };

describe("shouldPause", () => {
  it("pauses only on battery, with a known charge below the limit", () => {
    expect(shouldPause({ onBattery: true, percent: 19 })).toBe(true);
    expect(shouldPause({ onBattery: true, percent: 20 })).toBe(false);
    expect(shouldPause({ onBattery: true, percent: 80 })).toBe(false);
    expect(shouldPause({ onBattery: false, percent: 5 })).toBe(false);
    expect(shouldPause({ onBattery: true, percent: null })).toBe(false);
    expect(shouldPause(NONE)).toBe(false);
  });

  it("honours minPercent", () => {
    expect(shouldPause({ onBattery: true, percent: 30 }, { minPercent: 35 })).toBe(true);
    expect(shouldPause({ onBattery: true, percent: 30 }, { minPercent: 30 })).toBe(false);
    expect(shouldPause({ onBattery: true, percent: 0 }, { minPercent: 0 })).toBe(false);
  });
});

describe("parseWindowsBattery", () => {
  it("reads discharging and charging batteries", () => {
    expect(parseWindowsBattery('{"EstimatedChargeRemaining":42,"BatteryStatus":1}')).toEqual({ onBattery: true, percent: 42 });
    expect(parseWindowsBattery('{"EstimatedChargeRemaining":97,"BatteryStatus":2}')).toEqual({ onBattery: false, percent: 97 });
    expect(parseWindowsBattery('[{"EstimatedChargeRemaining":10,"BatteryStatus":5}]')).toEqual({ onBattery: true, percent: 10 });
  });

  it("treats empty or odd output as no battery", () => {
    expect(parseWindowsBattery("")).toEqual(NONE);
    expect(parseWindowsBattery("not json")).toEqual(NONE);
    expect(parseWindowsBattery("[]")).toEqual(NONE);
    expect(parseWindowsBattery("7")).toEqual(NONE);
    expect(parseWindowsBattery('{"EstimatedChargeRemaining":null,"BatteryStatus":null}')).toEqual(NONE);
    expect(parseWindowsBattery('{"EstimatedChargeRemaining":300,"BatteryStatus":1}')).toEqual({ onBattery: true, percent: null });
  });
});

describe("parseMacBattery", () => {
  it("reads pmset -g batt", () => {
    const battery = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t18%; discharging; 1:02 remaining present: true\n";
    const charging = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t64%; charging; 1:30 remaining present: true\n";
    expect(parseMacBattery(battery)).toEqual({ onBattery: true, percent: 18 });
    expect(parseMacBattery(charging)).toEqual({ onBattery: false, percent: 64 });
  });

  it("a desktop Mac has no battery", () => {
    expect(parseMacBattery("Now drawing from 'AC Power'\n")).toEqual(NONE);
  });
});

describe("parseLinuxBattery", () => {
  it("reads the first battery", () => {
    expect(parseLinuxBattery([{ status: "Discharging\n", capacity: "55\n" }])).toEqual({ onBattery: true, percent: 55 });
    expect(parseLinuxBattery([{ status: "Full\n", capacity: "100\n" }])).toEqual({ onBattery: false, percent: 100 });
    expect(parseLinuxBattery([{ status: "Discharging", capacity: "?" }])).toEqual({ onBattery: true, percent: null });
    expect(parseLinuxBattery([])).toEqual(NONE);
  });
});

describe("readPower", () => {
  const answer = (stdout: string, code = 0): Runner => async () => ({ code, stdout, stderr: "" });

  it("asks PowerShell on Windows", async () => {
    let seen = "";
    const runner: Runner = async (cmd, args) => {
      seen = `${cmd} ${args.join(" ")}`;
      return { code: 0, stdout: '{"EstimatedChargeRemaining":15,"BatteryStatus":1}', stderr: "" };
    };
    expect(await readPower(runner, { platform: "win32" })).toEqual({ onBattery: true, percent: 15 });
    expect(seen).toContain("Get-CimInstance Win32_Battery");
    expect(await readPower(answer("", 1), { platform: "win32" })).toEqual(NONE);
  });

  it("asks pmset on macOS", async () => {
    const out = "Now drawing from 'Battery Power'\n -InternalBattery-0\t30%; discharging";
    expect(await readPower(answer(out), { platform: "darwin" })).toEqual({ onBattery: true, percent: 30 });
    expect(await readPower(answer(out, 1), { platform: "darwin" })).toEqual(NONE);
  });

  it("reads /sys/class/power_supply on Linux", async () => {
    const dir = join(root, "supply");
    mkdirSync(join(dir, "BAT0"), { recursive: true });
    mkdirSync(join(dir, "AC"), { recursive: true });
    mkdirSync(join(dir, "BAT1"), { recursive: true }); // no files: skipped
    writeFileSync(join(dir, "BAT0", "status"), "Discharging\n");
    writeFileSync(join(dir, "BAT0", "capacity"), "12\n");
    expect(await readPower(answer(""), { platform: "linux", powerSupplyDir: dir })).toEqual({ onBattery: true, percent: 12 });
    expect(await readPower(answer(""), { platform: "linux", powerSupplyDir: join(root, "missing") })).toEqual(NONE);
  });

  it("never throws, and ignores other platforms", async () => {
    const throwing: Runner = async () => {
      throw new Error("boom");
    };
    expect(await readPower(throwing, { platform: "win32" })).toEqual(NONE);
    expect(await readPower(throwing, { platform: "freebsd" })).toEqual(NONE);
  });
});
