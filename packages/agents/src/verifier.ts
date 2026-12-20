import { checkChanges, vaultValuesFromEnv, type Policy, type Violation } from "@moonlighter/policy";
import type { Config } from "./config.ts";
import { run, untrustedEnv } from "./exec.ts";
import { snapshot } from "./git.ts";

export type Verdict =
  | { status: "pass"; tree: string; files: string[] }
  | { status: "failed"; reason: string; noChanges?: true }
  | { status: "blocked"; violations: Violation[] }
  | { status: "needs_you"; violations: Violation[] }
  | { status: "tripwire"; violations: Violation[] };

/** Guardrails first (cheap, and nothing forbidden should run), then the repo's own tests. */
export async function verify(
  config: Config,
  policy: Policy,
  worktree: string,
  base: string,
  pidFile: string,
  checks: string[] = [],
): Promise<Verdict> {
  const { tree, changes } = await snapshot(worktree, base);
  if (changes.length === 0) return { status: "failed", reason: "The worker made no changes.", noChanges: true };

  const violations = checkChanges(policy, changes, { secretValues: vaultValuesFromEnv(process.env) });
  const of = (action: Violation["action"]) => violations.filter((v) => v.action === action);
  if (of("tripwire").length > 0) return { status: "tripwire", violations: of("tripwire") };
  if (of("block").length > 0) return { status: "blocked", violations: of("block") };
  if (of("ask").length > 0) return { status: "needs_you", violations: of("ask") };

  const tests = await run(config.testCommand, [], {
    cwd: worktree,
    env: untrustedEnv(),
    shell: true,
    pidFile,
    timeoutMs: config.taskTimeoutMinutes * 60_000,
  });
  if (tests.timedOut) return { status: "failed", reason: `Tests timed out after ${config.taskTimeoutMinutes} minutes.` };
  if (tests.code !== 0) {
    return { status: "failed", reason: `Tests failed (exit ${tests.code}):\n${(tests.stdout + tests.stderr).slice(-4000)}` };
  }
  for (const command of checks) {
    const result = await run(command, [], {
      cwd: worktree,
      env: untrustedEnv(),
      shell: true,
      pidFile,
      timeoutMs: config.taskTimeoutMinutes * 60_000,
    });
    if (result.timedOut) return { status: "failed", reason: `Check \`${command}\` timed out after ${config.taskTimeoutMinutes} minutes.` };
    if (result.code !== 0) {
      return { status: "failed", reason: `Check \`${command}\` failed (exit ${result.code}):\n${(result.stdout + result.stderr).slice(-4000)}` };
    }
  }
  // `tree` was captured before the tests ran, so anything they wrote is not committed.
  return { status: "pass", tree, files: changes.map((c) => c.path) };
}
