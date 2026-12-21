import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Outcome } from "@moonlighter/agents";
import { Ledger, MAX_INSTRUCTION_CHARS, STEPS, postApproval, postToInbox, writeStopRequest, type Night } from "@moonlighter/daemon";
import type { Row, SupabaseClient } from "./client.ts";
import { cleanText } from "./sanitize.ts";

export interface CloudBridgeOptions {
  client: Pick<SupabaseClient, "select" | "insert" | "update">;
  stateDir: string;
  ledgerPath: string;
  intervalMs: number;
  /** Largest top-up one command may ask for. */
  maxTopupTokens: number;
  /** How long the laptop waits for a top-up answer; becomes the deadline of an escalation. Default 30. */
  topupWaitMinutes?: number;
  log: (who: string, message: string) => void;
  /** Milliseconds since the epoch. For tests. */
  now?: () => number;
}

interface Cursor {
  nightId: string;
  sessionId: string;
  lastEventId: number;
}

interface CloudEvent {
  kind: "step" | "outcome" | "note" | "budget" | "system" | "escalation" | "escalation-done" | "build";
  taskId?: string;
  text: string;
}

type LedgerEvent = { id: number; night: string; at: string; kind: string; detail: string };

const BATCH = 100;
const EVENT_TEXT_MAX = 200;
const MAX_BACKOFF_MS = 60_000;
const COMMAND_BATCH = 10;
const MAX_NOTE_CHARS = 1000;
const STAGE_PATTERN = /^[A-Za-z0-9-]{1,40}$/;
const CURSOR_FILE = "cloud-cursor.json";

const DEFAULT_TOPUP_WAIT_MINUTES = 30;
const TOPUP_STEP = 250_000;
const TOPUP_OPTIONS = [250_000, 500_000, 1_000_000];

const SESSION_STATUS: Record<string, string> = { finished: "done", tripwire: "failed" };

/** The structured top-up request the app shows on its "Needs you" screen. */
function topupRequest(event: LedgerEvent, waitMinutes: number): string {
  const needed = detailNumber(event.detail, "needed") ?? 0;
  const tasks = detailCount(event.detail, "tasks");
  const start = Date.parse(event.at);
  const deadline = new Date((Number.isNaN(start) ? Date.now() : start) + waitMinutes * 60_000).toISOString();
  return JSON.stringify({
    type: "topup",
    needed,
    tasks,
    recommended: Math.max(TOPUP_STEP, Math.ceil(needed / TOPUP_STEP) * TOPUP_STEP),
    options: TOPUP_OPTIONS,
    deadline,
  });
}

function topupDone(result: "granted" | "expired" | "capped", tokens: number | null): string {
  return JSON.stringify(tokens === null ? { type: "topup", result } : { type: "topup", result, tokens });
}

/** Tokens a capped top-up still applied: the ledger writes "N requested, M applied, limit L". */
function cappedTokens(detail: string): number | null {
  const applied = /(\d{1,15}) applied/.exec(detail);
  return applied ? Number(applied[1]) : null;
}

const BUILD_STAGES = ["supabase", "render", "vercel", "smoke"];
const DEPLOY_PREFIX = "deploy:";
const STAGE_STATE: Record<string, string> = { done: "done", needs_you: "needs_you", skipped: "skipped", rolled_back: "needs_you" };
const STAGE_DETAIL_MAX = 120;
const STAGE_URL_MAX = 200;
const MILESTONE_TITLE_MAX = 80;

interface StageRecord {
  status?: unknown;
  url?: unknown;
  detail?: unknown;
}

/** A `build` row: JSON the Build screen folds into its stage and milestone lists. Every body of one type has the same keys. */
function buildEvent(body: Record<string, unknown>, taskId?: string): CloudEvent {
  const event: CloudEvent = { kind: "build", text: JSON.stringify(body) };
  if (taskId !== undefined) event.taskId = taskId;
  return event;
}

function stageEvent(stage: string, state: string, url = "", detail = ""): CloudEvent {
  return buildEvent({ type: "stage", stage, state, url: cleanText(url, STAGE_URL_MAX), detail: cleanText(detail, STAGE_DETAIL_MAX) });
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The row for a deploy stage that just reached `record`, or "wait" while the record is still being written. */
function stageRecorded(event: LedgerEvent, night: Night, ledger: Ledger, task: string, stage: string): CloudEvent[] | "wait" {
  const record = ledger.step<StageRecord>(night.id, task, "record");
  if (!record) return ledger.eventsAfter(event.id, 1).length === 0 ? "wait" : [stageEvent(stage, "running")];
  const state = STAGE_STATE[textOf(record.status)] ?? "needs_you";
  return [stageEvent(stage, state, textOf(record.url), textOf(record.detail))];
}

/**
 * Build-screen rows for a ledger event, or `undefined` when the event is not one of them. Stage rows come from the
 * `deploy:<stage>` steps, milestone rows from the night's own tasks, approvals from the deploy's approval events.
 */
function describeBuild(event: LedgerEvent, night: Night, ledger: Ledger): CloudEvent[] | "wait" | null | undefined {
  const milestones = night.tasks.filter((t) => t.kind === "build-milestone");
  const [first = "", second = ""] = event.detail.split(" ");
  if (event.kind === "step.start" && first.startsWith(DEPLOY_PREFIX)) {
    const stage = first.slice(DEPLOY_PREFIX.length);
    if (!BUILD_STAGES.includes(stage)) return null;
    return second === "record" ? stageRecorded(event, night, ledger, first, stage) : [stageEvent(stage, "running")];
  }
  if (event.kind === "approval-request" || event.kind === "approval-done") {
    const stage = cleanText(first, 40);
    if (!STAGE_PATTERN.test(stage)) return null;
    const state = event.kind === "approval-request" ? "waiting" : cleanText(second, 20) || "timeout";
    return [buildEvent({ type: "approval", stage, state })];
  }
  if (milestones.length === 0) return undefined;
  switch (event.kind) {
    case "night.start":
      return [
        { kind: "system", text: `Night started with ${night.tasks.length} tasks` },
        ...milestones.map((t) => buildEvent({ type: "milestone", state: "pending", title: cleanText(t.title, MILESTONE_TITLE_MAX) }, t.id)),
        ...BUILD_STAGES.map((stage) => stageEvent(stage, "pending")),
      ];
    case "skipped":
    case "parked": {
      const id = event.detail.split(":")[0] ?? "";
      const found = milestones.find((t) => t.id === id);
      if (!found) return null;
      return [buildEvent({ type: "milestone", state: event.kind, title: cleanText(found.title, MILESTONE_TITLE_MAX) }, id)];
    }
    case "paused":
    case "unpaused":
      return [buildEvent({ type: "control", paused: event.kind === "paused" })];
    default:
      return undefined;
  }
}

/** What a ledger event looks like in the app, `null` to leave it out, or "wait" when it is not ready to send. */
function describe(
  event: LedgerEvent,
  night: Night,
  ledger: Ledger,
  nightStatus: string,
  waitMinutes: number,
): CloudEvent | CloudEvent[] | null | "wait" {
  const title = (id: string): string => cleanText(night.tasks.find((t) => t.id === id)?.title ?? id, 80);
  const built = describeBuild(event, night, ledger);
  if (built !== undefined) return built;
  switch (event.kind) {
    case "step.start": {
      const [taskId = "", step = ""] = event.detail.split(" ");
      const index = (STEPS as readonly string[]).indexOf(step);
      if (index < 0 || !night.tasks.some((t) => t.id === taskId)) return null;
      if (step === "record") {
        const outcome = ledger.step<Outcome>(night.id, taskId, "record");
        if (outcome) return { kind: "outcome", taskId, text: `Task "${title(taskId)}" finished: ${outcomeText(outcome)}` };
        if (nightStatus === "running") return "wait";
      }
      return { kind: "step", taskId, text: `Task "${title(taskId)}" step ${index + 1} of ${STEPS.length}: ${step}` };
    }
    case "night.start":
      return { kind: "system", text: `Night started with ${night.tasks.length} tasks` };
    case "restart":
      return { kind: "system", text: "Night restarted after an interruption" };
    case "stop":
      return { kind: "system", text: "Night stopped on request" };
    case "tripwire":
      return { kind: "system", text: "A tripwire stopped the night" };
    case "topup":
      return { kind: "escalation-done", text: topupDone("granted", detailNumber(event.detail, "tokens")) };
    case "topup-request":
      return { kind: "escalation", text: topupRequest(event, waitMinutes) };
    case "topup-expired":
      return { kind: "escalation-done", text: topupDone("expired", null) };
    case "topup-capped":
      return { kind: "escalation-done", text: topupDone("capped", cappedTokens(event.detail)) };
    case "error":
      return { kind: "note", text: `Error: ${event.detail}` };
    case "retry":
      return { kind: "note", text: "A task is being retried after a failed check" };
    case "provider-wait":
      return { kind: "note", text: "Waiting for the AI provider to recover" };
    case "resume":
      return { kind: "note", text: "A task resumed after an interruption" };
    case "power-pause":
      return { kind: "note", text: "Paused: the laptop is on low battery" };
    case "power-resume":
      return { kind: "note", text: "Power is back; continuing" };
    case "instruction":
      return { kind: "note", text: "A message from you was added to the night" };
    default:
      return null;
  }
}

function outcomeText(outcome: Outcome): string {
  if (outcome.status === "needs_you") return `needs you (${outcome.reason})`;
  return outcome.status;
}

function detailNumber(detail: string, key: string): number | null {
  try {
    const value = JSON.parse(detail)?.[key];
    return Number.isInteger(value) ? value : null;
  } catch {
    return null;
  }
}

function detailCount(detail: string, key: string): number {
  try {
    const value = JSON.parse(detail)?.[key];
    return Array.isArray(value) ? value.length : 0;
  } catch {
    return 0;
  }
}

function errorText(error: unknown): string {
  return cleanText(error instanceof Error ? error.message : "unknown error", EVENT_TEXT_MAX) || "unknown error";
}

/** Mirrors the latest night to the cloud and carries commands back to the daemon. Outgoing calls only. */
export class CloudBridge {
  private readonly now: () => number;
  private running: Promise<boolean> | null = null;
  private loop: Promise<void> | null = null;
  private stopping = false;
  private wake: (() => void) | null = null;
  private failures = 0;
  private lastError = "";
  private lastSynced = "";

  constructor(private readonly options: CloudBridgeOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Begins syncing every `intervalMs`. Does nothing when already started. */
  start(): void {
    if (this.loop) return;
    this.stopping = false;
    this.loop = this.run();
  }

  /**
   * Ends the loop, then syncs once more so the last events and the night's final status reach the cloud
   * (the night is usually over by now). Resolves when that pass is done. Does nothing extra if never started.
   */
  async stop(): Promise<void> {
    const started = this.loop !== null;
    this.stopping = true;
    this.wake?.();
    await this.loop;
    await this.running;
    this.loop = null;
    if (started) await this.tick();
  }

  /** One sync pass. Never throws; false when it failed. Calls made during a tick share that tick. */
  tick(): Promise<boolean> {
    this.running ??= this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      const ok = await this.tick();
      const { intervalMs } = this.options;
      const delay = ok ? intervalMs : Math.max(intervalMs, Math.min(MAX_BACKOFF_MS, intervalMs * 2 ** this.failures));
      await this.sleep(delay);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      const self = this;
      function done(): void {
        clearTimeout(timer);
        self.wake = null;
        resolve();
      }
      this.wake = done;
    });
  }

  private async pass(): Promise<boolean> {
    try {
      await this.syncNight();
      await this.takeCommands();
      if (this.failures > 0) this.options.log("cloud", "sync restored");
      this.failures = 0;
      this.lastError = "";
      return true;
    } catch (error) {
      this.failures = Math.min(this.failures + 1, 10);
      const message = errorText(error);
      if (message !== this.lastError) {
        this.lastError = message;
        this.options.log("cloud", `sync failed: ${message}`);
      }
      return false;
    }
  }

  private async syncNight(): Promise<void> {
    if (!existsSync(this.options.ledgerPath)) return;
    const ledger = new Ledger(this.options.ledgerPath, { readonly: true });
    try {
      const night = ledger.latestNight();
      if (!night) return;
      const session = await this.session(night, ledger);
      if (!session) return;
      await this.pushEvents(night, session, ledger);
    } finally {
      ledger.close();
    }
  }

  /** The session's id, or null when the user deleted it (it is then left alone for good). */
  private async session(night: Night & { status: string }, ledger: Ledger): Promise<string | null> {
    const { client } = this.options;
    const found = await client.select("sessions", { night_id: `eq.${night.id}`, select: "id,deleted_at", limit: "1" });
    const existing = found[0];
    if (!existing) {
      const prompt = night.tasks.length === 1 && String(night.tasks[0]?.id).startsWith("prompt-");
      const inserted = await client.insert(
        "sessions",
        {
          night_id: night.id,
          kind: prompt ? "prompt" : "night",
          title: prompt ? cleanText(night.tasks[0]?.title ?? "Prompt", 80) : `Night ${night.startedAt.slice(0, 10)}`,
          budget_tokens: ledger.budget(night.id),
          started_at: night.startedAt,
        },
        { returning: true },
      );
      const id = inserted[0]?.id;
      if (typeof id !== "string") throw new Error("the new session had no id");
      return id;
    }
    if (existing.deleted_at) return null;
    const patch = this.sessionPatch(night, ledger);
    const signature = `${existing.id}:${JSON.stringify(patch)}`;
    if (signature !== this.lastSynced) {
      await client.update("sessions", { id: `eq.${existing.id}` }, { ...patch, updated_at: new Date(this.now()).toISOString() });
      this.lastSynced = signature;
    }
    return existing.id as string;
  }

  /** Everything about an existing session that may change. Never the title. */
  private sessionPatch(night: Night & { status: string }, ledger: Ledger): Row {
    const events = ledger.events(night.id);
    const outcomes = night.tasks.map((t) => ledger.step<Outcome>(night.id, t.id, "record"));
    const lastMark = events.filter((e) => ["stop", "restart", "night.start"].includes(e.kind)).at(-1);
    const stopped = night.status === "running" && lastMark?.kind === "stop";
    const status = stopped ? "stopped" : (SESSION_STATUS[night.status] ?? (night.status === "running" ? "running" : "done"));
    return {
      status,
      budget_tokens: ledger.budget(night.id),
      tokens_used: ledger.spent(night.id).tokens,
      tasks_done: outcomes.filter((o) => o?.status === "done").length,
      tasks_needs_you: outcomes.filter((o) => o?.status === "needs_you" || o?.status === "blocked").length,
      ended_at: status === "running" ? null : (events.at(-1)?.at ?? null),
    };
  }

  private cursorFile(): string {
    return join(this.options.stateDir, CURSOR_FILE);
  }

  private readCursor(): Cursor | null {
    try {
      const value = JSON.parse(readFileSync(this.cursorFile(), "utf8"));
      if (typeof value?.nightId === "string" && typeof value.sessionId === "string" && Number.isInteger(value.lastEventId)) {
        return { nightId: value.nightId, sessionId: value.sessionId, lastEventId: value.lastEventId };
      }
    } catch {
      // No cursor yet, or an unreadable one: start from the beginning of the night.
    }
    return null;
  }

  private writeCursor(cursor: Cursor): void {
    const file = this.cursorFile();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(cursor));
    renameSync(`${file}.tmp`, file);
  }

  private async pushEvents(night: Night & { status: string }, sessionId: string, ledger: Ledger): Promise<void> {
    const saved = this.readCursor();
    let cursor: Cursor =
      saved?.nightId === night.id && saved.sessionId === sessionId ? saved : { nightId: night.id, sessionId, lastEventId: 0 };
    for (;;) {
      const batch = ledger.eventsAfter(cursor.lastEventId, BATCH);
      const rows: Row[] = [];
      let last = cursor.lastEventId;
      for (const event of batch) {
        const line = describe(event, night, ledger, night.status, this.options.topupWaitMinutes ?? DEFAULT_TOPUP_WAIT_MINUTES);
        if (line === "wait") break;
        last = event.id;
        if (!line) continue;
        for (const one of Array.isArray(line) ? line : [line]) {
          const structured = one.kind.startsWith("escalation") || one.kind === "build";
          rows.push({ session_id: sessionId, ts: event.at, kind: one.kind, task_id: one.taskId ?? null, text: structured ? one.text : cleanText(one.text, EVENT_TEXT_MAX) });
        }
      }
      if (rows.length > 0) await this.options.client.insert("events", rows);
      if (last !== cursor.lastEventId) {
        cursor = { ...cursor, lastEventId: last };
        this.writeCursor(cursor);
      }
      // A short batch, or one cut off at an event that is not ready, is the end of this tick's work.
      if (batch.length < BATCH || batch.at(-1)?.id !== last) return;
    }
  }

  private async takeCommands(): Promise<void> {
    const { client } = this.options;
    const pending = await client.select("commands", {
      status: "eq.pending",
      order: "created_at.asc",
      limit: String(COMMAND_BATCH),
    });
    for (const command of pending) {
      const id = `eq.${command.id}`;
      const claimed = await client.update(
        "commands",
        { id, status: "eq.pending" },
        { status: "taken", taken_at: new Date(this.now()).toISOString() },
      );
      if (claimed.length === 0) continue;
      let patch: Row;
      try {
        const rejection = this.act(command);
        patch = rejection ? { status: "rejected", note: rejection } : { status: "done" };
      } catch (error) {
        patch = { status: "rejected", note: errorText(error) };
      }
      try {
        await client.update("commands", { id }, patch);
      } catch (error) {
        // The command was acted on (or refused) and stays "taken", so it is never run twice.
        this.options.log("cloud", `could not mark a command ${String(patch.status)}: ${errorText(error)}`);
      }
    }
  }

  /** Does what the command asks. Returns why it was refused, or null when it was carried out. */
  private act(command: Row): string | null {
    const { stateDir, maxTopupTokens } = this.options;
    const at = new Date(this.now()).toISOString();
    const payload: Record<string, unknown> =
      command.payload && typeof command.payload === "object" ? (command.payload as Record<string, unknown>) : {};
    switch (command.type) {
      case "prompt": {
        const text = payload.text;
        if (typeof text !== "string" || text.length < 1 || text.length > MAX_INSTRUCTION_CHARS) {
          return `prompt needs text of 1 to ${MAX_INSTRUCTION_CHARS} characters`;
        }
        postToInbox(stateDir, { type: "task", text, at });
        return null;
      }
      case "topup": {
        const tokens = payload.tokens;
        if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < 1 || tokens > maxTopupTokens) {
          return `topup needs a whole number of tokens from 1 to ${maxTopupTokens}`;
        }
        postToInbox(stateDir, { type: "topup", tokens, at });
        return null;
      }
      case "instruction": {
        const text = typeof payload.text === "string" ? cleanText(payload.text, MAX_NOTE_CHARS) : "";
        if (text === "") return `instruction needs text of 1 to ${MAX_NOTE_CHARS} characters`;
        postToInbox(stateDir, { type: "instruction", kind: "instruction", text, at });
        return null;
      }
      case "approve":
      case "reject": {
        const stage = payload.stage;
        if (typeof stage !== "string" || !STAGE_PATTERN.test(stage)) {
          return `${command.type} needs a stage of 1 to 40 letters, digits or dashes`;
        }
        postApproval(stateDir, stage, command.type, at);
        return null;
      }
      case "stop":
        writeStopRequest(stateDir);
        return null;
      default:
        return "unknown command type";
    }
  }
}
