import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { daemonRunning } from "./stop.ts";

/** Messages for the running daemon. A union so more kinds (from the phone API, say) can be added. */
export type InboxMessage =
  | { type: "topup"; tokens: number; at: string }
  | { type: "task"; text: string; at: string }
  | { type: "instruction"; kind: "instruction" | "goal"; text: string; at: string; device?: string }
  | { type: "approval"; stage: string; decision: "approve" | "reject"; at: string };

const STAGE_PATTERN = /^[A-Za-z0-9-]{1,40}$/;

/** Longest instruction text, in characters. */
export const MAX_INSTRUCTION_CHARS = 2000;

const MAX_DEVICE_CHARS = 60;

export function inboxDir(stateDir: string): string {
  return join(stateDir, "inbox");
}

/** Keeps messages posted in the same millisecond in the order they were posted. */
let posted = 0;

/** Writes one message file atomically (temp file, then rename) and returns its path. */
export function postToInbox(stateDir: string, message: InboxMessage): string {
  const dir = inboxDir(stateDir);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${Date.now()}-${String(posted++).padStart(8, "0")}-${randomBytes(4).toString("hex")}.json`);
  writeFileSync(`${file}.tmp`, JSON.stringify(message));
  renameSync(`${file}.tmp`, file);
  return file;
}

function parseMessage(text: string): InboxMessage | null {
  const value: any = JSON.parse(text);
  if (value?.type === "topup" && Number.isInteger(value.tokens) && value.tokens > 0 && typeof value.at === "string") {
    return { type: "topup", tokens: value.tokens, at: value.at };
  }
  if (
    value?.type === "task" &&
    typeof value.text === "string" &&
    value.text.length >= 1 &&
    value.text.length <= MAX_INSTRUCTION_CHARS &&
    typeof value.at === "string"
  ) {
    return { type: "task", text: value.text, at: value.at };
  }
  if (
    value?.type === "instruction" &&
    (value.kind === "instruction" || value.kind === "goal") &&
    typeof value.text === "string" &&
    value.text.length >= 1 &&
    value.text.length <= MAX_INSTRUCTION_CHARS &&
    typeof value.at === "string"
  ) {
    const device = typeof value.device === "string" && value.device.length >= 1 && value.device.length <= MAX_DEVICE_CHARS ? { device: value.device } : {};
    return { type: "instruction", kind: value.kind, text: value.text, at: value.at, ...device };
  }
  if (
    value?.type === "approval" &&
    typeof value.stage === "string" &&
    STAGE_PATTERN.test(value.stage) &&
    (value.decision === "approve" || value.decision === "reject") &&
    typeof value.at === "string"
  ) {
    return { type: "approval", stage: value.stage, decision: value.decision, at: value.at };
  }
  return null;
}

/** Posts an approval or rejection of a build stage. Returns the message file's path. */
export function postApproval(stateDir: string, stage: string, decision: "approve" | "reject", at: string): string {
  return postToInbox(stateDir, { type: "approval", stage, decision, at });
}

const stamp = (name: string): number => Number.parseInt(name, 10) || 0;

/**
 * Reads and deletes every message, oldest first. Unreadable or invalid files are deleted and ignored. Never throws.
 * With `types`, only messages of those types are taken; the others stay for their own consumer.
 */
export function takeInbox<T extends InboxMessage["type"] = InboxMessage["type"]>(
  stateDir: string,
  types?: T[],
): Extract<InboxMessage, { type: T }>[] {
  return takeInboxEntries(stateDir, types).map((entry) => entry.message);
}

/** Like `takeInbox`, but each message comes with its file name, which is its id and never changes. */
export function takeInboxEntries<T extends InboxMessage["type"] = InboxMessage["type"]>(
  stateDir: string,
  types?: T[],
): { id: string; message: Extract<InboxMessage, { type: T }> }[] {
  const dir = inboxDir(stateDir);
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  names.sort((a, b) => stamp(a) - stamp(b) || a.localeCompare(b));
  const messages: { id: string; message: InboxMessage }[] = [];
  for (const name of names) {
    const file = join(dir, name);
    try {
      const message = parseMessage(readFileSync(file, "utf8"));
      if (message && types && !(types as string[]).includes(message.type)) continue;
      if (message) messages.push({ id: name, message });
    } catch {
      // Unreadable or not JSON: dropped below.
    }
    try {
      rmSync(file, { force: true, recursive: true });
    } catch {
      // A file that cannot be deleted is retried on the next call.
    }
  }
  return messages as { id: string; message: Extract<InboxMessage, { type: T }> }[];
}

export interface TopupResult {
  ok: boolean;
  /** The line to print. */
  message: string;
}

/** What `moonlighter topup <tokens>` does: checks the amount and that a night runs, then posts to the inbox. */
export function requestTopup(stateDir: string, tokens: number, options: { force?: boolean } = {}): TopupResult {
  if (!Number.isInteger(tokens) || tokens <= 0) {
    return { ok: false, message: "usage: moonlighter topup <tokens> (a positive whole number)" };
  }
  if (!options.force && !daemonRunning(stateDir)) {
    return { ok: false, message: "No Moonlighter night is running. Use --force to leave the top-up for the next night anyway." };
  }
  postToInbox(stateDir, { type: "topup", tokens, at: new Date().toISOString() });
  return { ok: true, message: `Top-up of ${tokens} tokens sent. The daemon applies it between tasks.` };
}
