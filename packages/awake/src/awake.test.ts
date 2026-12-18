import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  parseAcIndex,
  parseState,
  pmsetCommand,
  restorePlan,
  restoreStale,
  stateFile,
  startAwake,
  windowsApplyPlan,
  windowsRestorePlan,
} from "./awake.ts";
import { realRunner, realSpawn, type KeptProcess, type Runner, type Spawner } from "./runner.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-awake-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));
let n = 0;
const dir = () => {
  const d = join(root, `s${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};

const QUERY = (ac: string, dc = "0x00000001") => `
Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)
  GUID Alias: SCHEME_BALANCED
  Subgroup GUID: 4f971e89-eebd-4455-a8de-9e59040e7347  (Power buttons and lid)
    Power Setting GUID: 5ca83367-6e45-459f-a27b-476b1d01c936  (Lid close action)
      Possible Setting Index: 000
      Possible Setting Friendly Name: Do nothing
      Possible Setting Index: 001
      Possible Setting Friendly Name: Sleep
    Current AC Power Setting Index: ${ac}
    Current DC Power Setting Index: ${dc}
`;

const STANDBY = `
    Power Setting GUID: 29f6c1db-86da-48c5-9fdb-f2b67b1f44da  (Sleep after)
      Minimum Possible Setting: 0x00000000
      Maximum Possible Setting: 0xffffffff
      Possible Settings increment: 0x00000001
      Possible Settings units: Seconds
    Current AC Power Setting Index: 0x00000708
    Current DC Power Setting Index: 0x000002a3
`;

/** Records every command; answers from `answers` by "cmd args" prefix, else success. */
function fakeRunner(answers: Record<string, { code?: number; stdout?: string }> = {}) {
  const calls: string[] = [];
  const runner: Runner = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    const key = Object.keys(answers).find((k) => line.startsWith(k));
    const answer = key ? answers[key]! : {};
    return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: answer.code ? "denied" : "" };
  };
  return { runner, calls };
}

const WIN = {
  "powercfg /query SCHEME_CURRENT SUB_BUTTONS LIDACTION": { stdout: QUERY("0x00000001") },
  "powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE": { stdout: STANDBY },
};

function fakeSpawn() {
  const spawned: string[] = [];
  const killed: string[] = [];
  const spawn: Spawner = async (cmd, args) => {
    spawned.push([cmd, ...args].join(" "));
    return { kill: () => void killed.push(cmd) } satisfies KeptProcess;
  };
  return { spawn, spawned, killed };
}

describe("parseAcIndex", () => {
  it("reads the AC value, not the DC one", () => {
    expect(parseAcIndex(QUERY("0x00000002", "0x00000001"))).toBe(2);
    expect(parseAcIndex(STANDBY)).toBe(0x708);
  });

  it("does not depend on the labels (localized output) or on line endings", () => {
    const german = "Aktuelle Wechselstromeinstellung: 0x00000000\r\nAktuelle Gleichstromeinstellung: 0x00000001\r\n";
    expect(parseAcIndex(german)).toBe(0);
  });

  it("returns null for output without two hex values", () => {
    expect(parseAcIndex("")).toBeNull();
    expect(parseAcIndex("Current AC Power Setting Index: 0x00000001")).toBeNull();
    expect(parseAcIndex("The power scheme, subgroup or setting specified does not exist.")).toBeNull();
  });
});

describe("plans", () => {
  it("windows apply sets only what was saved, then activates the scheme", () => {
    expect(windowsApplyPlan({ lidAction: 1, standbyIdle: 1800 }).map((c) => c.args.join(" "))).toEqual([
      "/setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0",
      "/setacvalueindex SCHEME_CURRENT SUB_SLEEP STANDBYIDLE 0",
      "/setactive SCHEME_CURRENT",
    ]);
    expect(windowsApplyPlan({ lidAction: null, standbyIdle: 5 }).map((c) => c.args[3])).toEqual(["STANDBYIDLE", undefined]);
  });

  it("windows restore writes the saved values back", () => {
    expect(windowsRestorePlan({ lidAction: 1, standbyIdle: 1800 }).map((c) => c.args.at(-1))).toEqual(["1", "1800", "SCHEME_CURRENT"]);
  });

  it("pmset runs directly as root and through non-interactive sudo otherwise", () => {
    expect(pmsetCommand("direct", 1)).toEqual({ cmd: "pmset", args: ["-a", "disablesleep", "1"] });
    expect(pmsetCommand("sudo", 0)).toEqual({ cmd: "sudo", args: ["-n", "pmset", "-a", "disablesleep", "0"] });
  });

  it("restorePlan is empty where nothing was changed", () => {
    expect(restorePlan({ version: 1, platform: "linux", lidAction: null, standbyIdle: null, pmset: null })).toEqual([]);
    expect(restorePlan({ version: 1, platform: "darwin", lidAction: null, standbyIdle: null, pmset: null })).toEqual([]);
  });
});

describe("startAwake on Windows", () => {
  it("saves the originals before changing anything, changes them, and restores them on release", async () => {
    const stateDir = dir();
    const { runner, calls } = fakeRunner(WIN);
    const savedAtFirstSet: unknown[] = [];
    const watching: Runner = async (cmd, args) => {
      if (args[0] === "/setacvalueindex" && savedAtFirstSet.length === 0) {
        savedAtFirstSet.push(JSON.parse(readFileSync(stateFile(stateDir), "utf8")));
      }
      return runner(cmd, args);
    };
    const handle = await startAwake({ stateDir, platform: "win32", runner: watching });
    expect(savedAtFirstSet).toEqual([{ version: 1, platform: "win32", lidAction: 1, standbyIdle: 0x708, pmset: null }]);
    expect(calls.slice(2)).toEqual([
      "powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0",
      "powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP STANDBYIDLE 0",
      "powercfg /setactive SCHEME_CURRENT",
    ]);
    expect(existsSync(stateFile(stateDir))).toBe(true);

    calls.length = 0;
    await handle.release();
    await handle.release(); // idempotent
    expect(calls).toEqual([
      "powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 1",
      `powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP STANDBYIDLE ${0x708}`,
      "powercfg /setactive SCHEME_CURRENT",
    ]);
    expect(existsSync(stateFile(stateDir))).toBe(false);
  });

  it("only touches the setting it could read", async () => {
    const { runner, calls } = fakeRunner({ "powercfg /query SCHEME_CURRENT SUB_SLEEP": { code: 1 }, ...WIN });
    const handle = await startAwake({ stateDir: dir(), platform: "win32", runner });
    expect(calls.some((c) => c.includes("STANDBYIDLE 0"))).toBe(false);
    expect(calls.some((c) => c.includes("LIDACTION 0"))).toBe(true);
    expect(handle.notes.join("\n")).toContain("could not read STANDBYIDLE");
  });

  it("does not stop the night when powercfg is missing", async () => {
    const stateDir = dir();
    const { runner } = fakeRunner({ powercfg: { code: 127 } });
    const handle = await startAwake({ stateDir, platform: "win32", runner });
    expect(handle.notes.join("\n")).toContain("awake mode is off");
    expect(existsSync(stateFile(stateDir))).toBe(false);
    await handle.release();
  });

  it("reports failing set commands and a runner that throws", async () => {
    const failing = fakeRunner({ ...WIN, "powercfg /setactive": { code: 5 } });
    const handle = await startAwake({ stateDir: dir(), platform: "win32", runner: failing.runner });
    expect(handle.notes.join("\n")).toContain("failed (exit 5): denied");

    const throwing: Runner = async () => {
      throw new Error("spawn exploded");
    };
    const second = await startAwake({ stateDir: dir(), platform: "win32", runner: throwing });
    expect(second.notes.join("\n")).toContain("could not read LIDACTION: spawn exploded");
  });

  it("keeps awake.json when the restore fails, and startAwake then changes nothing", async () => {
    const stateDir = dir();
    const first = await startAwake({ stateDir, platform: "win32", runner: fakeRunner(WIN).runner });
    const broken = fakeRunner({ "powercfg /setactive": { code: 1 } });
    const saved = readFileSync(stateFile(stateDir), "utf8");
    await first.release();
    // release above worked; recreate the leftover and fail the restore:
    writeFileSync(stateFile(stateDir), saved);
    const notes = await restoreStale(stateDir, { runner: broken.runner });
    expect(notes[0]).toContain("could not restore");
    expect(existsSync(stateFile(stateDir))).toBe(true);

    const calls = fakeRunner(WIN);
    const second = await startAwake({ stateDir, platform: "win32", runner: broken.runner });
    expect(second.notes.join("\n")).toContain("nothing was changed");
    expect(readFileSync(stateFile(stateDir), "utf8")).toBe(saved);
    expect(calls.calls).toEqual([]);
  });
});

describe("a laptop that hides the lid-close setting", () => {
  const HIDDEN_ATTRIBUTES = "powercfg -attributes SUB_BUTTONS 5ca83367-6e45-459f-a27b-476b1d01c936";

  /** Reports nothing for LIDACTION until it has been un-hidden, like Modern Standby laptops do. */
  function hidingRunner(options: { unhideFails?: boolean } = {}) {
    const calls: string[] = [];
    let hidden = true;
    const runner: Runner = async (cmd, args) => {
      const line = [cmd, ...args].join(" ");
      calls.push(line);
      if (line === HIDDEN_ATTRIBUTES) return { code: 0, stdout: hidden ? "ATTRIB_HIDE\r\n" : "", stderr: "" };
      if (line === `${HIDDEN_ATTRIBUTES} -ATTRIB_HIDE`) {
        if (options.unhideFails) return { code: 5, stdout: "", stderr: "denied" };
        hidden = false;
      }
      if (line === `${HIDDEN_ATTRIBUTES} +ATTRIB_HIDE`) hidden = true;
      if (line.startsWith("powercfg /query SCHEME_CURRENT SUB_BUTTONS LIDACTION")) {
        return { code: 0, stdout: hidden ? "Power Scheme GUID: x  (Balanced)\n  GUID Alias: SCHEME_BALANCED\n" : QUERY("0x00000001"), stderr: "" };
      }
      if (line.startsWith("powercfg /query SCHEME_CURRENT SUB_SLEEP")) return { code: 0, stdout: STANDBY, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    return { runner, calls };
  }

  it("un-hides it to read the original, keeps the lid awake, and hides it again on release", async () => {
    const stateDir = dir();
    const { runner, calls } = hidingRunner();
    const handle = await startAwake({ stateDir, platform: "win32", runner });
    expect(JSON.parse(readFileSync(stateFile(stateDir), "utf8"))).toEqual({
      version: 1, platform: "win32", lidAction: 1, standbyIdle: 0x708, pmset: null, lidUnhid: true,
    });
    expect(calls).toContain("powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0");
    expect(handle.notes.join("\n")).toContain("hidden by this laptop");

    calls.length = 0;
    await handle.release();
    expect(calls).toEqual([
      "powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 1",
      `powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP STANDBYIDLE ${0x708}`,
      `${HIDDEN_ATTRIBUTES} +ATTRIB_HIDE`,
      "powercfg /setactive SCHEME_CURRENT",
    ]);
    expect(existsSync(stateFile(stateDir))).toBe(false);
  });

  it("writes its note before un-hiding, so a crash in between still hides it again", async () => {
    const stateDir = dir();
    const { runner } = hidingRunner();
    const seenAtUnhide: unknown[] = [];
    const watching: Runner = async (cmd, args) => {
      if (args.at(-1) === "-ATTRIB_HIDE") seenAtUnhide.push(JSON.parse(readFileSync(stateFile(stateDir), "utf8")));
      return runner(cmd, args);
    };
    await startAwake({ stateDir, platform: "win32", runner: watching });
    expect(seenAtUnhide).toEqual([{ version: 1, platform: "win32", lidAction: null, standbyIdle: null, pmset: null, lidUnhid: true }]);

    // The leftover from a crash right after un-hiding restores by hiding it again.
    writeFileSync(stateFile(stateDir), JSON.stringify(seenAtUnhide[0]));
    const after = fakeRunner();
    await restoreStale(stateDir, { runner: after.runner });
    expect(after.calls).toEqual([`${HIDDEN_ATTRIBUTES} +ATTRIB_HIDE`, "powercfg /setactive SCHEME_CURRENT"]);
  });

  it("puts things back and says so when it cannot un-hide the setting", async () => {
    const stateDir = dir();
    const { runner, calls } = hidingRunner({ unhideFails: true });
    const handle = await startAwake({ stateDir, platform: "win32", runner });
    expect(calls).not.toContain("powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0");
    expect(handle.notes.join("\n")).toContain("could not read LIDACTION");
    expect(JSON.parse(readFileSync(stateFile(stateDir), "utf8"))).toMatchObject({ lidAction: null, standbyIdle: 0x708 });
    expect(JSON.parse(readFileSync(stateFile(stateDir), "utf8")).lidUnhid).toBeUndefined();
  });

  it("leaves a lid setting that is simply unreadable (not hidden) alone", async () => {
    const { runner, calls } = fakeRunner({ "powercfg /query SCHEME_CURRENT SUB_BUTTONS": { code: 1 }, "powercfg /query SCHEME_CURRENT SUB_SLEEP": { stdout: STANDBY } });
    await startAwake({ stateDir: dir(), platform: "win32", runner });
    expect(calls.some((c) => c.includes("-ATTRIB_HIDE"))).toBe(false);
  });

  it("parseState accepts the un-hide note and rejects a malformed one", () => {
    const base = { version: 1, platform: "win32", lidAction: 1, standbyIdle: null, pmset: null };
    expect(parseState(JSON.stringify({ ...base, lidUnhid: true }))).toEqual({ ...base, lidUnhid: true });
    expect(parseState(JSON.stringify({ ...base, lidUnhid: "yes" }))).toBeNull();
    expect(parseState(JSON.stringify({ ...base, lidUnhid: false }))).toBeNull();
  });
});

describe("restoreStale", () => {
  it("restores after a simulated crash, and the next start does not overwrite the originals", async () => {
    const stateDir = dir();
    // "Crash": start awake mode and never release it.
    await startAwake({ stateDir, platform: "win32", runner: fakeRunner(WIN).runner });
    const originals = readFileSync(stateFile(stateDir), "utf8");
    expect(JSON.parse(originals)).toMatchObject({ lidAction: 1, standbyIdle: 0x708 });

    // The machine now holds our values (0), so a naive second start would save 0 as the "original".
    const after = fakeRunner({
      "powercfg /query SCHEME_CURRENT SUB_BUTTONS": { stdout: QUERY("0x00000000") },
      "powercfg /query SCHEME_CURRENT SUB_SLEEP": { stdout: STANDBY.replace("0x00000708", "0x00000000") },
    });
    const handle = await startAwake({ stateDir, platform: "win32", runner: after.runner });
    expect(after.calls.slice(0, 3)).toEqual([
      "powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 1",
      `powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP STANDBYIDLE ${0x708}`,
      "powercfg /setactive SCHEME_CURRENT",
    ]);
    expect(handle.notes[0]).toContain("restored");
    expect(JSON.parse(readFileSync(stateFile(stateDir), "utf8"))).toMatchObject({ lidAction: 0, standbyIdle: 0 });
  });

  it("restores a macOS pmset leftover and deletes the file", async () => {
    const stateDir = dir();
    writeFileSync(stateFile(stateDir), JSON.stringify({ version: 1, platform: "darwin", lidAction: null, standbyIdle: null, pmset: "sudo" }));
    const { runner, calls } = fakeRunner();
    expect(await restoreStale(stateDir, { runner })).toEqual(["restored the power settings saved by an earlier run"]);
    expect(calls).toEqual(["sudo -n pmset -a disablesleep 0"]);
    expect(existsSync(stateFile(stateDir))).toBe(false);
  });

  it("does nothing without a file, and discards one it cannot read", async () => {
    const stateDir = dir();
    const { runner, calls } = fakeRunner();
    expect(await restoreStale(stateDir, { runner })).toEqual([]);
    writeFileSync(stateFile(stateDir), "{not json");
    expect((await restoreStale(stateDir, { runner }))[0]).toContain("not readable");
    expect(existsSync(stateFile(stateDir))).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("parseState", () => {
  it("accepts what we write and rejects other shapes", () => {
    const ok = { version: 1, platform: "win32", lidAction: 1, standbyIdle: null, pmset: null };
    expect(parseState(JSON.stringify(ok))).toEqual(ok);
    expect(parseState(JSON.stringify({ ...ok, version: 2 }))).toBeNull();
    expect(parseState(JSON.stringify({ ...ok, lidAction: "1" }))).toBeNull();
    expect(parseState(JSON.stringify({ ...ok, pmset: "yes" }))).toBeNull();
    expect(parseState("null")).toBeNull();
  });
});

describe("startAwake on macOS", () => {
  const mac = (extra: Record<string, { code?: number }> = {}) => ({ ...fakeSpawn(), ...fakeRunner(extra) });

  it("as root: caffeinate plus pmset, both undone on release", async () => {
    const stateDir = dir();
    const f = mac();
    const handle = await startAwake({ stateDir, platform: "darwin", runner: f.runner, spawn: f.spawn, uid: 0 });
    expect(f.spawned).toEqual([`caffeinate -dims -w ${process.pid}`]);
    expect(f.calls).toEqual(["pmset -a disablesleep 1"]);
    expect(JSON.parse(readFileSync(stateFile(stateDir), "utf8")).pmset).toBe("direct");
    await handle.release();
    expect(f.killed).toEqual(["caffeinate"]);
    expect(f.calls).toEqual(["pmset -a disablesleep 1", "pmset -a disablesleep 0"]);
    expect(existsSync(stateFile(stateDir))).toBe(false);
  });

  it("with passwordless sudo it goes through sudo -n", async () => {
    const f = mac();
    await startAwake({ stateDir: dir(), platform: "darwin", runner: f.runner, spawn: f.spawn, uid: 501 });
    expect(f.calls).toEqual(["sudo -n true", "sudo -n pmset -a disablesleep 1"]);
  });

  it("without root or sudo it skips pmset and says so", async () => {
    const stateDir = dir();
    const f = mac({ "sudo -n true": { code: 1 } });
    const handle = await startAwake({ stateDir, platform: "darwin", runner: f.runner, spawn: f.spawn, uid: null });
    expect(f.calls).toEqual(["sudo -n true"]);
    expect(handle.notes.join("\n")).toContain("pmset disablesleep skipped");
    expect(existsSync(stateFile(stateDir))).toBe(false);
    await handle.release();
    expect(f.killed).toEqual(["caffeinate"]);
  });

  it("carries on when caffeinate cannot start", async () => {
    const f = mac({ "sudo -n true": { code: 1 } });
    const handle = await startAwake({ stateDir: dir(), platform: "darwin", runner: f.runner, spawn: async () => null, uid: 501 });
    expect(handle.notes[0]).toContain("caffeinate could not be started");
    await handle.release();
  });
});

describe("startAwake on Linux and elsewhere", () => {
  it("holds a systemd inhibitor and kills it on release", async () => {
    const f = fakeSpawn();
    const handle = await startAwake({ stateDir: dir(), platform: "linux", runner: fakeRunner().runner, spawn: f.spawn });
    expect(f.spawned).toEqual([
      `systemd-inhibit --what=handle-lid-switch:sleep:idle --who=moonlighter --why=overnight run tail --pid=${process.pid} -f /dev/null`,
    ]);
    await handle.release();
    expect(f.killed).toEqual(["systemd-inhibit"]);
  });

  it("reports a missing systemd-inhibit and continues", async () => {
    const handle = await startAwake({ stateDir: dir(), platform: "linux", spawn: async () => null });
    expect(handle.notes.join("\n")).toContain("systemd-inhibit is not available");
    await handle.release();
  });

  it("reports unsupported platforms and unexpected errors instead of throwing", async () => {
    expect((await startAwake({ stateDir: dir(), platform: "freebsd" })).notes.join("\n")).toContain("not supported on freebsd");
    const blocked = join(root, "file-not-dir");
    writeFileSync(blocked, "x");
    const handle = await startAwake({ stateDir: join(blocked, "sub"), platform: "win32", runner: fakeRunner(WIN).runner });
    expect(handle.notes.join("\n")).toContain("awake mode failed");
  });

  it("release reports a failing undo instead of throwing", async () => {
    const throwing = { kill: () => { throw new Error("no such process"); } };
    const handle = await startAwake({ stateDir: dir(), platform: "linux", spawn: async () => throwing });
    await handle.release();
    expect(handle.notes.join("\n")).toContain("release failed: no such process");
  });
});

describe("real runner and spawner", () => {
  it("runs a command and reports output and exit codes", async () => {
    expect(await realRunner(process.execPath, ["-e", "console.log('hi')"])).toMatchObject({ code: 0, stdout: "hi\n" });
    expect(await realRunner(process.execPath, ["-e", "process.exit(3)"])).toMatchObject({ code: 3 });
    expect((await realRunner("moonlighter-no-such-program", [])).code).toBe(127);
  });

  it("keeps a child until it is killed, and returns null for a missing program", async () => {
    const child = await realSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    expect(child).not.toBeNull();
    child?.kill();
    expect(await realSpawn("moonlighter-no-such-program", [])).toBeNull();
  });
});
