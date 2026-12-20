import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";

/** A plan file is a short text file; anything bigger is a mistake. */
export const MAX_PLAN_BYTES = 1024 * 1024;

/**
 * Reads a plan file the user named on the command line. The path may come from a person or from an agent
 * driving the command, so it is checked first: it must be a regular `.md` file inside `base` (the current
 * folder by default), after symbolic links are resolved, and no larger than `MAX_PLAN_BYTES`.
 */
export function readPlanFile(file: string, base: string = process.cwd()): string {
  if (file.includes("\0")) throw new Error("The plan file path is not valid.");
  if (extname(file).toLowerCase() !== ".md") throw new Error(`The plan file must be a Markdown file ending in .md: ${file}`);
  const root = realpathSync(resolve(base));
  let real: string;
  try {
    real = realpathSync(resolve(root, file));
  } catch {
    throw new Error(`No such file: ${file}`);
  }
  const inside = relative(root, real);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error(`The plan file must be inside the current folder (${root}). Change to its folder first: ${file}`);
  }
  const info = statSync(real);
  if (!info.isFile()) throw new Error(`The plan file is not a regular file: ${file}`);
  if (info.size > MAX_PLAN_BYTES) throw new Error(`The plan file is larger than ${MAX_PLAN_BYTES} bytes: ${file}`);
  return readFileSync(real, "utf8");
}
