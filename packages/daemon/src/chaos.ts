import { writeFileSync } from "node:fs";

/**
 * Test hook. With MOONLIGHTER_KILL_AT="verify:during" and MOONLIGHTER_KILL_MARKER=<file>, the process
 * hard-kills itself the first time it reaches that point. The marker stops it firing again on restart.
 */
export function killPoint(step: string, phase: "before" | "during" | "after"): void {
  const { MOONLIGHTER_KILL_AT: at, MOONLIGHTER_KILL_MARKER: marker } = process.env;
  if (!marker || at !== `${step}:${phase}`) return;
  try {
    writeFileSync(marker, at, { flag: "wx" });
  } catch {
    return; // Already fired once.
  }
  process.kill(process.pid, "SIGKILL");
}
