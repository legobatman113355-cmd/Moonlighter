import { describe, expect, it } from "vitest";
import { unattendedProblems } from "./preflight.ts";

describe("unattendedProblems", () => {
  it("is empty when awake mode is confirmed", () => {
    const notes = ["keeping the machine awake on AC power (lid close and sleep timeout disabled)"];
    expect(unattendedProblems(notes, "win32")).toEqual([]);
    expect(unattendedProblems([], "linux")).toEqual([]);
  });

  it("ignores a note about a setting that was hidden and handled", () => {
    const note = "the lid-close setting was hidden by this laptop; it is shown while the night runs and hidden again afterwards";
    expect(unattendedProblems([note], "win32")).toEqual([]);
  });

  it("reports a setting that could not be read, with the Windows advice", () => {
    const problems = unattendedProblems(["could not read LIDACTION from powercfg; it is left alone"], "win32");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("could not read LIDACTION from powercfg; it is left alone.");
    expect(problems[0]).toContain("Run the terminal as administrator");
    expect(problems[0]).toContain("Power Options");
  });

  it("reports a command that failed", () => {
    const problems = unattendedProblems(['"powercfg /setacvalueindex" failed (exit 1): Access is denied'], "win32");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("Access is denied");
  });

  it("reports a platform where awake mode could not start", () => {
    const problems = unattendedProblems(["awake mode is not supported on freebsd"], "freebsd");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("not supported on freebsd");
    expect(problems[0]).toContain("Keep the machine awake by hand");
  });

  it("reports a missing inhibitor on Linux and a skipped pmset on macOS", () => {
    expect(unattendedProblems(["systemd-inhibit is not available; the machine may sleep"], "linux")[0]).toContain("Install systemd-inhibit");
    const mac = unattendedProblems(["pmset disablesleep skipped: not root and sudo needs a password"], "darwin");
    expect(mac[0]).toContain("passwordless sudo");
  });

  it("returns one problem per bad note and keeps the good ones out", () => {
    const notes = ["awake mode is off: no power setting could be read", "keeping the machine awake on AC power", "caffeinate could not be started"];
    expect(unattendedProblems(notes, "darwin")).toHaveLength(2);
  });
});
