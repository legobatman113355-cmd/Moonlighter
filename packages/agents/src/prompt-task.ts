import { randomBytes } from "node:crypto";
import type { Task } from "./planner.ts";

/** Longest prompt a person may queue, in characters. */
export const MAX_PROMPT_CHARS = 2000;

const TITLE_CHARS = 80;

const RULES = `Rules:
- Make the smallest change that does the job. Do not refactor anything else.
- Only edit files under packages/. Do not touch CI config, lockfiles, .env files, sonar-project.properties or vitest.config.ts.
- Do not silence a rule with NOSONAR or a disable comment, do not skip or delete tests, and do not exclude anything from coverage.
- All existing tests must still pass.
- If the request cannot be done within these rules, make no change and say why plainly.
- Do not commit, push or create branches. Leave your changes in the working tree.`;

/**
 * Turns a person's prompt into one task. The text is untrusted: it is only ever placed in the prompt
 * string handed to Tirion as a single argument, never in a shell command or a path.
 */
export function taskFromPrompt(text: string, random: () => string = () => randomBytes(4).toString("hex")): Task {
  const body = text.trim();
  if (body === "") throw new Error("the prompt is empty");
  if (text.length > MAX_PROMPT_CHARS) throw new Error(`the prompt is longer than ${MAX_PROMPT_CHARS} characters`);
  const firstLine = (body.split(/\r?\n/)[0] ?? "").split(/\s+/).filter(Boolean).join(" ");
  const title = firstLine.length > TITLE_CHARS ? `${firstLine.slice(0, TITLE_CHARS - 1)}…` : firstLine;
  return {
    id: `prompt-${random()}`,
    kind: "custom",
    title,
    risk: "low",
    path: ".",
    value: 10,
    estimatedTokens: 150_000,
    prompt: `${body}\n\n${RULES}`,
  };
}
