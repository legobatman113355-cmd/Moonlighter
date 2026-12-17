import { existsSync, rmSync } from "node:fs";
import type { FileChange } from "@moonlighter/policy";
import { run } from "./exec.ts";

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run("git", ["-c", "core.quotepath=off", ...args], { cwd });
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** Creates a detached worktree at `base`, replacing whatever a killed run left at `dir`. */
export async function freshWorktree(repo: string, dir: string, base: string): Promise<void> {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  await git(repo, "worktree", "prune");
  await git(repo, "worktree", "add", "--force", "--detach", dir, base);
}

/** Puts an existing worktree back to `base`. Ignored files (node_modules) stay. */
export async function resetWorktree(dir: string, base: string): Promise<void> {
  await git(dir, "reset", "--hard", base);
  await git(dir, "clean", "-fd");
}

/** Stages everything in the worktree and returns the resulting tree plus its diff against `base`. */
export async function snapshot(dir: string, base: string): Promise<{ tree: string; changes: FileChange[] }> {
  await git(dir, "add", "-A");
  const tree = (await git(dir, "write-tree")).trim();
  const names = (await git(dir, "diff", "--name-only", "--no-renames", "-z", base, tree)).split("\0").filter(Boolean);
  const read = async (rev: string, path: string): Promise<string | null> => {
    const result = await run("git", ["show", `${rev}:${path}`], { cwd: dir });
    return result.code === 0 ? result.stdout : null;
  };
  const changes: FileChange[] = [];
  for (const path of names) changes.push({ path, before: await read(base, path), after: await read(tree, path) });
  return { tree, changes };
}
