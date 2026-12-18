import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { realRunner, type Runner } from "./runner.ts";

/*
 * Heat is deliberately not watched. There is no portable, trustworthy temperature reading across
 * Windows, macOS and Linux, and inventing one would pause (or fail to pause) nights for no real reason.
 */

export interface PowerStatus {
  onBattery: boolean;
  /** Charge in percent, or null when unknown (or when there is no battery). */
  percent: number | null;
}

export const NO_BATTERY: PowerStatus = { onBattery: false, percent: null };

/** Win32_Battery.BatteryStatus values that mean the battery is being drained: discharging, low, critical. */
const DISCHARGING = new Set([1, 4, 5]);

const WINDOWS_QUERY =
  "Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus | ConvertTo-Json -Compress";

function validPercent(value: number): number | null {
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

/** Output of the Win32_Battery query: nothing (no battery), one object, or an array of them. */
export function parseWindowsBattery(stdout: string): PowerStatus {
  const text = stdout.trim();
  if (!text) return NO_BATTERY;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return NO_BATTERY;
  }
  const first = Array.isArray(data) ? data[0] : data;
  if (typeof first !== "object" || first === null) return NO_BATTERY;
  const { EstimatedChargeRemaining: charge, BatteryStatus: status } = first as Record<string, unknown>;
  return {
    onBattery: typeof status === "number" && DISCHARGING.has(status),
    percent: typeof charge === "number" ? validPercent(charge) : null,
  };
}

/** Output of `pmset -g batt`. */
export function parseMacBattery(stdout: string): PowerStatus {
  const onBattery = /drawing from 'Battery Power'/i.test(stdout);
  const match = /(\d{1,3})%/.exec(stdout);
  return { onBattery, percent: match ? validPercent(Number(match[1])) : null };
}

export interface LinuxSupply {
  /** Contents of the `status` file, e.g. "Discharging". */
  status: string;
  /** Contents of the `capacity` file, e.g. "87". */
  capacity: string;
}

/** The first battery found under /sys/class/power_supply. */
export function parseLinuxBattery(supplies: LinuxSupply[]): PowerStatus {
  const first = supplies[0];
  if (!first) return NO_BATTERY;
  const text = first.capacity.trim();
  return {
    onBattery: first.status.trim().toLowerCase() === "discharging",
    percent: /^\d+$/.test(text) ? validPercent(Number(text)) : null,
  };
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export function readLinuxSupplies(dir: string): LinuxSupply[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.startsWith("BAT")).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
  const supplies: LinuxSupply[] = [];
  for (const name of names) {
    const status = readText(join(dir, name, "status"));
    const capacity = readText(join(dir, name, "capacity"));
    if (status !== null && capacity !== null) supplies.push({ status, capacity });
  }
  return supplies;
}

export interface ReadPowerOptions {
  platform?: NodeJS.Platform;
  powerSupplyDir?: string;
}

/** Never throws: anything unreadable counts as "no battery", so a broken probe cannot stall a night. */
export async function readPower(runner: Runner = realRunner, options: ReadPowerOptions = {}): Promise<PowerStatus> {
  const platform = options.platform ?? process.platform;
  try {
    if (platform === "linux") return parseLinuxBattery(readLinuxSupplies(options.powerSupplyDir ?? "/sys/class/power_supply"));
    if (platform === "win32") {
      const result = await runner("powershell", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_QUERY]);
      return result.code === 0 ? parseWindowsBattery(result.stdout) : NO_BATTERY;
    }
    if (platform === "darwin") {
      const result = await runner("pmset", ["-g", "batt"]);
      return result.code === 0 ? parseMacBattery(result.stdout) : NO_BATTERY;
    }
  } catch {
    // Fall through: unknown power state.
  }
  return NO_BATTERY;
}

/** Pause only when we know the machine is draining its battery below the limit. */
export function shouldPause(power: PowerStatus, options: { minPercent?: number } = {}): boolean {
  const minPercent = options.minPercent ?? 20;
  return power.onBattery && power.percent !== null && power.percent < minPercent;
}
