import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { realRunner, realSpawn, type KeptProcess, type Runner, type Spawner } from "./runner.ts";

export interface AwakeOptions {
  stateDir: string;
  platform?: NodeJS.Platform;
  runner?: Runner;
  spawn?: Spawner;
  /** Effective user id (macOS: root may call pmset directly). Defaults to process.getuid(). */
  uid?: number | null;
}

export interface AwakeHandle {
  /** What could not be done, and what was done. Meant for the night log. */
  notes: string[];
  /** Undo everything. Safe to call twice; never throws. */
  release(): Promise<void>;
}

export interface Command {
  cmd: string;
  args: string[];
}

/** What awake.json holds: the originals, written before anything is changed. */
export interface SavedState {
  version: 1;
  platform: string;
  /** Windows: AC value of the lid-close action, null when it could not be read (and so was not changed). */
  lidAction: number | null;
  /** Windows: AC value of the system sleep timeout in seconds, null when it was not changed. */
  standbyIdle: number | null;
  /** macOS: how `pmset -a disablesleep` was run, null when it was not. */
  pmset: "direct" | "sudo" | null;
  /** Windows: the lid setting was hidden and we un-hid it, so restoring must hide it again. */
  lidUnhid?: true;
}

type WindowsSetting = { subgroup: string; setting: string };
const LID_ACTION: WindowsSetting = { subgroup: "SUB_BUTTONS", setting: "LIDACTION" };
const STANDBY_IDLE: WindowsSetting = { subgroup: "SUB_SLEEP", setting: "STANDBYIDLE" };

export function stateFile(stateDir: string): string {
  return join(stateDir, "awake.json");
}

/**
 * The AC value in `powercfg /query` output. The labels are localized, so rely on the layout instead:
 * the current AC and DC values are the last two lines that end in a hex number.
 */
export function parseAcIndex(output: string): number | null {
  const hexes: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /\b0x([0-9a-f]+)\s*$/i.exec(line);
    if (match?.[1]) hexes.push(match[1]);
  }
  const ac = hexes[hexes.length - 2];
  return ac === undefined ? null : Number.parseInt(ac, 16);
}

export function windowsQuery(item: WindowsSetting): Command {
  return { cmd: "powercfg", args: ["/query", "SCHEME_CURRENT", item.subgroup, item.setting] };
}

function windowsSet(item: WindowsSetting, value: number): Command {
  return { cmd: "powercfg", args: ["/setacvalueindex", "SCHEME_CURRENT", item.subgroup, item.setting, String(value)] };
}

/** The lid-close action has a fixed id on every Windows version, whatever language it is displayed in. */
const LID_ACTION_GUID = "5ca83367-6e45-459f-a27b-476b1d01c936";

/** `powercfg -attributes`: with no flag it reports the attributes; "show" removes ATTRIB_HIDE, "hide" adds it back. */
export function lidVisibility(change: "report" | "show" | "hide"): Command {
  const flag = change === "show" ? ["-ATTRIB_HIDE"] : change === "hide" ? ["+ATTRIB_HIDE"] : [];
  return { cmd: "powercfg", args: ["-attributes", LID_ACTION.subgroup, LID_ACTION_GUID, ...flag] };
}

const APPLY_SCHEME: Command = { cmd: "powercfg", args: ["/setactive", "SCHEME_CURRENT"] };

/** Lid action 0 = do nothing, sleep timeout 0 = never; only for the settings we managed to save. */
export function windowsApplyPlan(saved: Pick<SavedState, "lidAction" | "standbyIdle">): Command[] {
  const plan: Command[] = [];
  if (saved.lidAction !== null) plan.push(windowsSet(LID_ACTION, 0));
  if (saved.standbyIdle !== null) plan.push(windowsSet(STANDBY_IDLE, 0));
  return [...plan, APPLY_SCHEME];
}

export function windowsRestorePlan(saved: Pick<SavedState, "lidAction" | "standbyIdle"> & { lidUnhid?: true }): Command[] {
  const plan: Command[] = [];
  if (saved.lidAction !== null) plan.push(windowsSet(LID_ACTION, saved.lidAction));
  if (saved.standbyIdle !== null) plan.push(windowsSet(STANDBY_IDLE, saved.standbyIdle));
  if (saved.lidUnhid) plan.push(lidVisibility("hide"));
  return [...plan, APPLY_SCHEME];
}

export function pmsetCommand(mode: "direct" | "sudo", value: 0 | 1): Command {
  const args = ["-a", "disablesleep", String(value)];
  return mode === "direct" ? { cmd: "pmset", args } : { cmd: "sudo", args: ["-n", "pmset", ...args] };
}

/**
 * Both helpers watch the daemon's pid and exit by themselves when it is gone. A daemon that is hard-killed
 * (the pull-the-plug test, a crash) never runs release(), and a helper that outlived it would hold the
 * machine awake until the next reboot.
 */
export function caffeinateCommand(pid: number): Command {
  return { cmd: "caffeinate", args: ["-dims", "-w", String(pid)] };
}

export function inhibitCommand(pid: number): Command {
  return {
    cmd: "systemd-inhibit",
    args: ["--what=handle-lid-switch:sleep:idle", "--who=moonlighter", "--why=overnight run", "tail", `--pid=${pid}`, "-f", "/dev/null"],
  };
}

export function restorePlan(state: SavedState): Command[] {
  if (state.platform === "win32") return windowsRestorePlan(state);
  if (state.platform === "darwin" && state.pmset) return [pmsetCommand(state.pmset, 0)];
  return [];
}

function describe(command: Command): string {
  return [command.cmd, ...command.args].join(" ");
}

/** Runs the commands in order; returns one note per failure and carries on. */
async function runAll(runner: Runner, commands: Command[]): Promise<string[]> {
  const failures: string[] = [];
  for (const command of commands) {
    try {
      const result = await runner(command.cmd, command.args);
      if (result.code !== 0) {
        const why = result.stderr.trim().split("\n")[0] ?? "";
        failures.push(`"${describe(command)}" failed (exit ${result.code})${why ? `: ${why}` : ""}`);
      }
    } catch (error) {
      failures.push(`"${describe(command)}" failed: ${(error as Error).message}`);
    }
  }
  return failures;
}

function writeState(file: string, state: SavedState): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, JSON.stringify(state));
  renameSync(temp, file);
}

const nullableNumber = (value: unknown): value is number | null => value === null || typeof value === "number";

/** Null when the text is not a state file we wrote. */
export function parseState(text: string): SavedState | null {
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    const { version, platform, lidAction, standbyIdle, pmset, lidUnhid } = data;
    if (version !== 1 || typeof platform !== "string") return null;
    if (!nullableNumber(lidAction) || !nullableNumber(standbyIdle)) return null;
    if (pmset !== null && pmset !== "direct" && pmset !== "sudo") return null;
    if (lidUnhid !== undefined && lidUnhid !== true) return null;
    return { version, platform, lidAction, standbyIdle, pmset, ...(lidUnhid === true ? { lidUnhid: true as const } : {}) };
  } catch {
    return null;
  }
}

/** Puts the saved settings back and deletes awake.json, but only if every command worked. */
async function restoreState(file: string, state: SavedState, runner: Runner): Promise<string[]> {
  const failures = await runAll(runner, restorePlan(state));
  if (failures.length > 0) return [`could not restore the saved power settings; they stay in ${file}`, ...failures];
  rmSync(file, { force: true });
  return [];
}

/**
 * Undoes what a run that never reached release() left behind. Returns notes about what happened;
 * when a restore fails awake.json is kept so the next attempt can try again.
 */
export async function restoreStale(stateDir: string, options: { runner?: Runner } = {}): Promise<string[]> {
  const file = stateFile(stateDir);
  if (!existsSync(file)) return [];
  const state = parseState(readFileSync(file, "utf8"));
  if (!state) {
    rmSync(file, { force: true });
    return [`${file} was not readable and was removed; check the power settings by hand`];
  }
  const failures = await restoreState(file, state, options.runner ?? realRunner);
  return failures.length > 0 ? failures : ["restored the power settings saved by an earlier run"];
}

function makeHandle(notes: string[], undo: () => Promise<string[]>): AwakeHandle {
  let released = false;
  return {
    notes,
    async release() {
      if (released) return;
      released = true;
      try {
        notes.push(...(await undo()));
      } catch (error) {
        notes.push(`release failed: ${(error as Error).message}`);
      }
    },
  };
}

async function readSetting(runner: Runner, item: WindowsSetting, notes: string[]): Promise<number | null> {
  const query = windowsQuery(item);
  try {
    const result = await runner(query.cmd, query.args);
    const value = result.code === 0 ? parseAcIndex(result.stdout) : null;
    if (value === null) notes.push(`could not read ${item.setting} from powercfg; it is left alone`);
    return value;
  } catch (error) {
    notes.push(`could not read ${item.setting}: ${(error as Error).message}`);
    return null;
  }
}

/**
 * Laptops with Modern Standby often hide the lid-close setting: powercfg then reports nothing for it,
 * although Windows still honours a value. Un-hide it, read it, and remember to hide it again. The note
 * goes into awake.json first, so a crash half-way through cannot leave the setting visible for good.
 */
async function readHiddenLid(file: string, runner: Runner, notes: string[]): Promise<{ value: number | null; unhid: boolean }> {
  const report = await runner(lidVisibility("report").cmd, lidVisibility("report").args).catch(() => null);
  if (!report || report.code !== 0 || !/ATTRIB_HIDE/.test(report.stdout)) return { value: null, unhid: false };
  writeState(file, { version: 1, platform: "win32", lidAction: null, standbyIdle: null, pmset: null, lidUnhid: true });
  if ((await runAll(runner, [lidVisibility("show")])).length === 0) {
    const value = await readSetting(runner, LID_ACTION, notes);
    if (value !== null) {
      notes.push("the lid-close setting was hidden by this laptop; it is shown while the night runs and hidden again afterwards");
      return { value, unhid: true };
    }
  }
  await runAll(runner, [lidVisibility("hide")]);
  rmSync(file, { force: true });
  return { value: null, unhid: false };
}

async function startWindows(file: string, runner: Runner, notes: string[]): Promise<AwakeHandle> {
  const firstTry: string[] = [];
  let lidAction = await readSetting(runner, LID_ACTION, firstTry);
  let lidUnhid = false;
  if (lidAction === null) {
    const hidden = await readHiddenLid(file, runner, notes);
    lidAction = hidden.value;
    lidUnhid = hidden.unhid;
    if (!lidUnhid) notes.push(...firstTry);
  }
  const standbyIdle = await readSetting(runner, STANDBY_IDLE, notes);
  if (lidAction === null && standbyIdle === null) {
    notes.push("awake mode is off: no power setting could be read");
    return makeHandle(notes, async () => []);
  }
  const saved: SavedState = { version: 1, platform: "win32", lidAction, standbyIdle, pmset: null, ...(lidUnhid ? { lidUnhid: true as const } : {}) };
  writeState(file, saved);
  const failures = await runAll(runner, windowsApplyPlan(saved));
  notes.push(...failures);
  if (failures.length === 0) notes.push("keeping the machine awake on AC power (lid close and sleep timeout disabled)");
  return makeHandle(notes, () => restoreState(file, saved, runner));
}

async function pmsetMode(runner: Runner, uid: number | null): Promise<"direct" | "sudo" | null> {
  if (uid === 0) return "direct";
  const sudo = await runner("sudo", ["-n", "true"]);
  return sudo.code === 0 ? "sudo" : null;
}

async function startMac(options: AwakeOptions, file: string, runner: Runner, notes: string[]): Promise<AwakeHandle> {
  const spawnKept = options.spawn ?? realSpawn;
  const caffeinate = caffeinateCommand(process.pid);
  const child: KeptProcess | null = await spawnKept(caffeinate.cmd, caffeinate.args);
  notes.push(child ? "caffeinate is holding the machine awake" : "caffeinate could not be started");
  const uid = options.uid !== undefined ? options.uid : (process.getuid?.() ?? null);
  const mode = await pmsetMode(runner, uid).catch(() => null);
  let saved: SavedState | null = null;
  if (mode) {
    saved = { version: 1, platform: "darwin", lidAction: null, standbyIdle: null, pmset: mode };
    writeState(file, saved);
    notes.push(...(await runAll(runner, [pmsetCommand(mode, 1)])));
  } else {
    notes.push("pmset disablesleep skipped: not root and sudo needs a password; closing the lid will still sleep this Mac");
  }
  const state = saved;
  return makeHandle(notes, async () => {
    child?.kill();
    return state ? restoreState(file, state, runner) : [];
  });
}

async function startLinux(options: AwakeOptions, notes: string[]): Promise<AwakeHandle> {
  const spawnKept = options.spawn ?? realSpawn;
  const inhibit = inhibitCommand(process.pid);
  const child = await spawnKept(inhibit.cmd, inhibit.args);
  notes.push(child ? "systemd-inhibit is holding the machine awake" : "systemd-inhibit is not available; the machine may sleep");
  return makeHandle(notes, async () => {
    child?.kill();
    return [];
  });
}

/**
 * Keeps the machine awake until release(). Whatever is missing or fails is reported in `notes`; this
 * never throws, because a night must not stop for want of a power setting.
 */
export async function startAwake(options: AwakeOptions): Promise<AwakeHandle> {
  const runner = options.runner ?? realRunner;
  const platform = options.platform ?? process.platform;
  const file = stateFile(options.stateDir);
  const notes = await restoreStale(options.stateDir, { runner });
  if (existsSync(file)) {
    notes.push("awake mode is off: settings from an earlier run could not be restored, so nothing was changed");
    return makeHandle(notes, async () => []);
  }
  try {
    if (platform === "win32") return await startWindows(file, runner, notes);
    if (platform === "darwin") return await startMac(options, file, runner, notes);
    if (platform === "linux") return await startLinux(options, notes);
    notes.push(`awake mode is not supported on ${platform}`);
  } catch (error) {
    notes.push(`awake mode failed: ${(error as Error).message}`);
  }
  return makeHandle(notes, async () => []);
}
