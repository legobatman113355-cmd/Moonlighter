// Pure helpers: grouping, formatting, validation. No DOM, no network, no clock of their own.

export const MAX_PROMPT = 2000;
export const WARN_PROMPT_AT = 1800;
export const MAX_QUESTION = 500;
export const ASK_MODE_KEY = "moonlighter.askMode";
export const ASK_MODES = ["ask", "task"];
export const ASK_PLACEHOLDER = "Ask about tonight's run or any earlier one";
export const ASK_SUGGESTIONS = ["What is the crew doing now?", "What needs me?", "Summarise last night", "How many tokens are left?"];
export const MAX_ASK_MESSAGES = 40;
export const MAX_TITLE = 80;
export const MIN_TOPUP = 1;
export const MAX_TOPUP = 10_000_000;
export const STEPS = ["plan", "worktree", "tirion", "verify", "commit", "gate", "record"];
export const TOPUP_PRESETS = [250_000, 500_000, 1_000_000];
export const LIVE_WITHIN_MS = 15_000;
export const MAX_REASON = 160;
export const EXPIRED_TEXT = "No answer in time, the crew will wrap up";
export const MAX_BACKOFF_MS = 30_000;

const DAY_MS = 86_400_000;

export const STATUS_LABELS = {
  queued: "Queued",
  running: "Running",
  done: "Done",
  stopped: "Stopped",
  failed: "Failed",
};

export function statusLabel(status) {
  return STATUS_LABELS[status] ?? "Unknown";
}

/** The config object the page was given, or null when it is missing or incomplete. */
export function readConfig(source) {
  const url = typeof source?.url === "string" ? source.url.trim() : "";
  const anonKey = typeof source?.anonKey === "string" ? source.anonKey.trim() : "";
  if (!url.startsWith("https://") || anonKey === "") return null;
  return { url, anonKey };
}

export function dayStart(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function groupLabel(daysAgo) {
  if (daysAgo <= 0) return "Today";
  if (daysAgo === 1) return "Yesterday";
  if (daysAgo <= 7) return "Previous 7 days";
  return "Older";
}

/** Sessions that are not deleted, newest first, under Today / Yesterday / Previous 7 days / Older. Empty groups are left out. */
export function groupHistory(sessions, now) {
  const today = dayStart(now);
  const live = sessions
    .filter((s) => !s.deleted_at)
    .map((s) => ({ session: s, time: Date.parse(s.started_at) || 0 }))
    .sort((a, b) => b.time - a.time);
  const groups = [];
  for (const { session, time } of live) {
    const label = groupLabel(Math.round((today - dayStart(time)) / DAY_MS));
    const last = groups.at(-1);
    if (last?.label === label) last.items.push(session);
    else groups.push({ label, items: [session] });
  }
  return groups;
}

/** Case-insensitive title filter. */
export function filterSessions(sessions, query) {
  const needle = String(query ?? "").trim().toLowerCase();
  if (needle === "") return sessions;
  return sessions.filter((s) => String(s.title ?? "").toLowerCase().includes(needle));
}

export function truncate(text, max) {
  const value = String(text ?? "");
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** A signed-in email short enough for the sidebar footer. */
export function shortEmail(email, max = 24) {
  const value = String(email ?? "");
  if (value.length <= max) return value;
  const at = value.lastIndexOf("@");
  if (at < 1) return truncate(value, max);
  const domain = value.slice(at);
  const room = max - domain.length - 1;
  return room >= 3 ? `${value.slice(0, room)}…${domain}` : truncate(value, max);
}

function trimNumber(x) {
  const text = x >= 100 ? x.toFixed(0) : x.toFixed(1);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/** 1_200_000 -> "1.2M", 250_000 -> "250K", 900 -> "900". */
export function formatTokens(value) {
  const n = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (n >= 999_500) return `${trimNumber(n / 1e6)}M`;
  if (n >= 1000) return `${trimNumber(n / 1e3)}K`;
  return String(Math.round(n));
}

/** Percentage of the budget used, 0 to 100. */
export function usagePercent(used, budget) {
  if (!(budget > 0)) return 0;
  return Math.max(0, Math.min(100, Math.round((used / budget) * 100)));
}

export function greeting(hour) {
  if (hour >= 5 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 18) return "Good afternoon";
  return "Good evening";
}

/** "14:05" for today, otherwise "18 Dec, 14:05". */
export function formatTime(iso, now) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const date = new Date(ms);
  const clock = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (dayStart(ms) === dayStart(now)) return clock;
  return `${date.toLocaleDateString([], { day: "numeric", month: "short" })}, ${clock}`;
}

export function validatePrompt(raw) {
  const text = String(raw ?? "").trim();
  if (text === "") return { ok: false, error: "Write a task for the crew first" };
  if (text.length > MAX_PROMPT) return { ok: false, error: `A prompt can be at most ${MAX_PROMPT} characters` };
  return { ok: true, text };
}

export function validateTitle(raw) {
  const title = String(raw ?? "").trim();
  if (title === "") return { ok: false, error: "A title can't be empty" };
  if (title.length > MAX_TITLE) return { ok: false, error: `A title can be at most ${MAX_TITLE} characters` };
  return { ok: true, title };
}

/** A question for the assistant: 1 to 500 characters once trimmed. */
export function validateQuestion(raw) {
  const text = String(raw ?? "").trim();
  if (text === "") return { ok: false, error: "Write a question first" };
  if (text.length > MAX_QUESTION) return { ok: false, error: `A question can be at most ${MAX_QUESTION} characters` };
  return { ok: true, text };
}

/** The JSON body for `POST /api/ask`. The session id is left out when no session is open. */
export function buildAskBody(question, sessionId) {
  const body = { question: String(question ?? "").trim() };
  if (typeof sessionId === "string" && sessionId !== "") body.sessionId = sessionId;
  return body;
}

/** A short sentence for a failed ask. `status` is the HTTP status, or 0 when no answer arrived. */
export function askErrorMessage(status) {
  if (status === 0) return "Can't reach the server";
  if (status === 400) return "That question was not accepted";
  if (status === 401) return "Your session ended. Sign in again";
  if (status === 405) return "Asking is not available here";
  if (status === 429) return "Too many questions, wait a minute";
  if (status === 500) return "Ask is not configured";
  return "The assistant could not answer right now";
}

/** "ask" or "task": what was remembered, "ask" when nothing usable is stored. */
export function readAskMode(storage) {
  try {
    const value = storage.getItem(ASK_MODE_KEY);
    return ASK_MODES.includes(value) ? value : "ask";
  } catch {
    return "ask";
  }
}

export function writeAskMode(storage, mode) {
  if (!ASK_MODES.includes(mode)) return;
  try {
    storage.setItem(ASK_MODE_KEY, mode);
  } catch {
    // Storage full or blocked: the choice lasts until the page closes.
  }
}

/** The conversation with the newest `MAX_ASK_MESSAGES` kept. */
export function trimAskMessages(messages) {
  return messages.length > MAX_ASK_MESSAGES ? messages.slice(messages.length - MAX_ASK_MESSAGES) : messages;
}

/** Accepts "250000", "250,000" or a number; whole tokens from 1 to 10,000,000. */
export function validateTopup(raw) {
  const text = String(raw ?? "").trim().replaceAll(",", "");
  const limits = `${MIN_TOPUP.toLocaleString("en-US")} to ${MAX_TOPUP.toLocaleString("en-US")}`;
  if (!/^\d{1,9}$/.test(text)) return { ok: false, error: `Enter a whole number of tokens from ${limits}` };
  const tokens = Number(text);
  if (tokens < MIN_TOPUP || tokens > MAX_TOPUP) return { ok: false, error: `A top-up is ${limits} tokens` };
  return { ok: true, tokens };
}

/** Counter text for the composer: shown only near the limit (nine tenths of it). */
export function counterText(length, limit = MAX_PROMPT) {
  return length >= Math.round(limit * 0.9) ? `${length} / ${limit}` : "";
}

/** "live", "reconnecting", "offline" or "connecting", from what the polls have seen. */
export function connectionStatus({ online, failures, lastOk, now }) {
  if (!online) return "offline";
  if (failures > 0) return "reconnecting";
  if (!lastOk) return "connecting";
  return now - lastOk < LIVE_WITHIN_MS ? "live" : "reconnecting";
}

export const CONNECTION_LABELS = {
  live: "Live",
  reconnecting: "Reconnecting",
  offline: "Offline",
  connecting: "Connecting",
};

/** The next poll delay: the base interval, doubling with each failure up to 30 seconds. */
export function backoffDelay(base, failures) {
  if (failures <= 0) return base;
  return Math.min(MAX_BACKOFF_MS, base * 2 ** Math.min(failures, 10));
}

const STEP_TEXT = / step (\d+) of \d+: ([a-z]+)$/;

function taskTitleFrom(text, end) {
  const head = text.slice(0, end);
  const body = head.startsWith('Task "') ? head.slice(6) : head;
  return body.endsWith('"') ? body.slice(0, -1) : body;
}

/** What the laptop wrote for a step or an outcome event, or null when the text is something else. */
export function parseTaskEvent(event) {
  const text = String(event.text ?? "");
  const step = STEP_TEXT.exec(text);
  if (event.kind === "step" && step) {
    return { type: "step", title: taskTitleFrom(text, step.index), step: step[2] };
  }
  const marker = '" finished: ';
  const at = text.indexOf(marker);
  if (event.kind === "outcome" && at > 0) {
    const result = text.slice(at + marker.length);
    const title = taskTitleFrom(text, at + 1);
    if (result.startsWith("needs you")) {
      return { type: "outcome", title, status: "needs_you", reason: result.slice(9).replace(/^ \(/, "").replace(/\)$/, "") };
    }
    if (result.startsWith("blocked")) return { type: "outcome", title, status: "blocked", reason: "" };
    return { type: "outcome", title, status: "done", reason: "" };
  }
  return null;
}

export const OUTCOME_LABELS = { done: "Done", needs_you: "Needs you", blocked: "Blocked" };

/** Each chip of a task: done, current or todo, from the steps seen so far. */
export function stepChips(task) {
  const seen = task.steps.map((name) => STEPS.indexOf(name)).filter((i) => i >= 0);
  const highest = seen.length > 0 ? Math.max(...seen) : -1;
  return STEPS.map((name, index) => {
    let state = "todo";
    if (task.outcome ? seen.includes(index) || index <= highest : index < highest) state = "done";
    else if (index === highest) state = "current";
    return { name, state };
  });
}

// ---- escalations: things the crew cannot decide alone ----------------------------------------

function parseObject(text) {
  try {
    const value = JSON.parse(String(text ?? ""));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const wholeNumber = (value) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

/** An `escalation` row as the app uses it, or null when its text is not a usable request. Never throws. */
export function parseEscalation(event) {
  const body = parseObject(event?.text);
  if (!body || typeof body.type !== "string" || body.type === "") return null;
  const options = Array.isArray(body.options)
    ? body.options.filter((n) => Number.isInteger(n) && n >= MIN_TOPUP && n <= MAX_TOPUP)
    : [];
  return {
    id: event.id,
    session_id: event.session_id ?? null,
    ts: event.ts,
    type: body.type,
    needed: wholeNumber(body.needed),
    tasks: wholeNumber(body.tasks),
    recommended: Number.isInteger(body.recommended) && body.recommended > 0 ? body.recommended : null,
    options: options.length > 0 ? options : TOPUP_PRESETS,
    deadline: Date.parse(body.deadline),
  };
}

/** An `escalation-done` row as `{ id, session_id, type, result, tokens }`, or null. */
export function parseEscalationDone(event) {
  const body = parseObject(event?.text);
  if (!body || typeof body.type !== "string" || body.type === "") return null;
  return {
    id: event.id,
    session_id: event.session_id ?? null,
    type: body.type,
    result: typeof body.result === "string" ? body.result : "",
    tokens: Number.isFinite(body.tokens) ? body.tokens : null,
  };
}

/**
 * Requests still waiting for an answer, newest first. One is closed by a later `escalation-done` of the
 * same type in the same session, or by its deadline (a missing deadline counts as passed). `graceMs`
 * keeps a request whose deadline passed that recently, so it can still say that nobody answered.
 */
export function openEscalations(escalations, dones, now, graceMs = 0) {
  const finished = (dones ?? []).map(parseEscalationDone).filter(Boolean);
  return (escalations ?? [])
    .map(parseEscalation)
    .filter(Boolean)
    .filter((e) => e.deadline + graceMs > now)
    .filter((e) => !finished.some((d) => d.type === e.type && d.session_id === e.session_id && d.id > e.id))
    .sort((a, b) => b.id - a.id);
}

/** The amounts to offer: the request's options plus its recommendation, smallest first. */
export function topupChoices(escalation) {
  const all = new Set(escalation.options);
  const rec = escalation.recommended;
  if (rec !== null && rec >= MIN_TOPUP && rec <= MAX_TOPUP) all.add(rec);
  return [...all].sort((a, b) => a - b);
}

/** "Answer within 24 min", or the sentence for a missed deadline. */
export function countdownText(deadline, now) {
  const left = deadline - now;
  if (!(left > 0)) return EXPIRED_TEXT;
  if (left < 60_000) return `Answer within ${Math.ceil(left / 1000)} s`;
  const minutes = Math.ceil(left / 60_000);
  if (minutes < 60) return `Answer within ${minutes} min`;
  const rest = minutes % 60;
  return `Answer within ${Math.floor(minutes / 60)} h${rest > 0 ? ` ${rest} min` : ""}`;
}

/** The tasks Tirion could not finish: `needs you` outcome rows, newest first, with title and reason. */
export function needsYouTasks(rows, dismissed = []) {
  return (rows ?? [])
    .filter((row) => row?.kind === "outcome" && String(row.text ?? "").includes("needs you"))
    .map((row) => ({ row, parsed: parseTaskEvent(row) }))
    .filter(({ row, parsed }) => parsed?.status === "needs_you" && !dismissed.includes(row.id))
    .map(({ row, parsed }) => ({
      id: row.id,
      session_id: row.session_id ?? null,
      taskId: row.task_id ?? null,
      title: parsed.title,
      reason: truncate(parsed.reason, MAX_REASON),
      ts: row.ts,
    }))
    .sort((a, b) => b.id - a.id);
}

/** The number on the "Needs you" badge. */
export function needsCount(open, tasks) {
  return open.length + tasks.length;
}

/** "(2) Moonlighter" while something needs you. */
export function pageTitle(count) {
  return count > 0 ? `(${count}) Moonlighter` : "Moonlighter";
}

/** A readable line for an escalation row in a session, or null when the row is of another kind. */
export function escalationLine(event) {
  if (event?.kind === "escalation") {
    const request = parseEscalation(event);
    if (request?.type === "topup") return `Asked you for a top-up of about ${formatTokens(request.needed)} tokens`;
    return "Asked for your decision";
  }
  if (event?.kind === "escalation-done") {
    const done = parseEscalationDone(event);
    if (done?.type !== "topup") return "A decision was settled";
    if (done.result === "granted") return done.tokens === null ? "Top-up approved" : `Top-up approved: ${formatTokens(done.tokens)} tokens`;
    if (done.result === "expired") return "No top-up arrived in time";
    if (done.result === "capped") return "Top-up capped by the night's limit";
    return "A top-up request was settled";
  }
  return null;
}

/**
 * The conversation for a session: the opening message, then tasks (grouped by task id, in order of
 * first appearance) and plain notes, in the order the events arrived.
 */
export function buildConversation(session, events) {
  const blocks = [];
  const byTask = new Map();
  for (const event of events) {
    if (event.kind === "build") continue;
    const parsed = event.task_id ? parseTaskEvent(event) : null;
    if (!parsed) {
      const line = escalationLine(event);
      if (line) blocks.push({ type: "note", id: event.id, kind: "system", text: line, ts: event.ts });
      else blocks.push({ type: "note", id: event.id, kind: event.kind, text: String(event.text ?? ""), ts: event.ts });
      continue;
    }
    let task = byTask.get(event.task_id);
    if (!task) {
      task = { type: "task", id: event.task_id, title: parsed.title, steps: [], outcome: null, ts: event.ts };
      byTask.set(event.task_id, task);
      blocks.push(task);
    }
    if (parsed.type === "step") {
      if (!task.steps.includes(parsed.step)) task.steps.push(parsed.step);
    } else {
      task.outcome = { status: parsed.status, reason: parsed.reason, ts: event.ts };
    }
  }
  const opening = session?.kind === "prompt" ? { type: "prompt", text: session.title } : { type: "start", ts: session?.started_at };
  return [opening, ...blocks];
}

// ---- build: stages, milestones, approvals ------------------------------------------------------

export const BUILD_STAGES = ["supabase", "render", "vercel", "smoke"];
export const BUILD_STATE_LABELS = {
  pending: "Pending",
  running: "Running",
  done: "Done",
  needs_you: "Needs you",
  parked: "Parked",
  skipped: "Skipped",
};
export const STAGE_LABELS = { supabase: "Supabase", render: "Render", vercel: "Vercel", smoke: "Smoke tests" };
const MILESTONE_ID = /^[A-Za-z0-9]{1,12}$/;

/** "M3" for the task id "m-m3". */
export function milestoneLabel(taskId) {
  return String(taskId ?? "").replace(/^m-/i, "").toUpperCase();
}

/** A link is shown only for an https address; anything else stays plain text. */
export function safeUrl(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text.startsWith("https://") || /\s/.test(text)) return "";
  try {
    return new URL(text).protocol === "https:" ? text : "";
  } catch {
    return "";
  }
}

function stateOf(value, fallback) {
  return Object.hasOwn(BUILD_STATE_LABELS, value) ? value : fallback;
}

function foldOutcome(milestone, parsed) {
  if (parsed.status === "done") return { ...milestone, state: "done", reason: "" };
  const skipped = parsed.reason.startsWith("skipped");
  return { ...milestone, state: skipped ? "skipped" : "needs_you", reason: parsed.reason };
}

/**
 * The Build screen from a session's events, in order: `build` rows (stage, milestone, approval, control) plus the
 * step and outcome rows of the milestone tasks. Nothing here is markup; every string is shown as text.
 */
export function deriveBuild(events) {
  const stages = new Map(BUILD_STAGES.map((name) => [name, { name, state: "pending", url: "", detail: "" }]));
  const milestones = new Map();
  const approvals = new Set();
  let paused = false;
  let isBuild = false;
  for (const event of events ?? []) {
    if (event?.kind === "build") {
      const body = parseObject(event.text);
      if (!body) continue;
      isBuild = true;
      if (body.type === "stage" && typeof body.stage === "string") {
        const before = stages.get(body.stage) ?? { name: body.stage, state: "pending", url: "", detail: "" };
        stages.set(body.stage, { name: body.stage, state: stateOf(body.state, before.state), url: String(body.url ?? ""), detail: String(body.detail ?? "") });
      } else if (body.type === "milestone" && event.task_id) {
        const before = milestones.get(event.task_id);
        milestones.set(event.task_id, { id: event.task_id, title: String(body.title ?? before?.title ?? ""), state: stateOf(body.state, "pending"), reason: before?.reason ?? "" });
      } else if (body.type === "approval" && typeof body.stage === "string") {
        if (body.state === "waiting") approvals.add(body.stage);
        else approvals.delete(body.stage);
      } else if (body.type === "control") {
        paused = body.paused === true;
      }
      continue;
    }
    const known = event?.task_id ? milestones.get(event.task_id) : undefined;
    if (!known) continue;
    const parsed = parseTaskEvent(event);
    if (parsed?.type === "step") milestones.set(known.id, { ...known, state: "running", reason: "" });
    else if (parsed?.type === "outcome") milestones.set(known.id, foldOutcome(known, parsed));
  }
  const stageList = [...stages.values()].map((stage) => {
    const waiting = approvals.has(stage.name);
    return { ...stage, state: waiting ? "needs_you" : stage.state, waiting, url: safeUrl(stage.url) };
  });
  const milestoneList = [...milestones.values()].map((m) => ({ ...m, label: milestoneLabel(m.id) }));
  const current = milestoneList.find((m) => m.state === "running") ?? milestoneList.find((m) => m.state === "pending") ?? null;
  const waitingExtra = [...approvals].filter((name) => !stages.has(name));
  return {
    isBuild,
    paused,
    stages: stageList,
    milestones: milestoneList,
    current,
    urls: stageList.filter((s) => s.url !== "").map((s) => ({ stage: s.name, url: s.url })),
    approvals: [...stageList.filter((s) => s.waiting).map((s) => s.name), ...waitingExtra],
  };
}

/**
 * The exact instruction text the laptop's replan parser accepts, or null for anything else.
 * `action` is skip, retry, pause or resume; `id` is a milestone label such as M3 for skip and retry.
 */
export function instructionText(action, id) {
  if (action === "pause" || action === "resume") return action;
  if ((action === "skip" || action === "retry") && MILESTONE_ID.test(String(id ?? ""))) return `${action} ${String(id).toUpperCase()}`;
  return null;
}
