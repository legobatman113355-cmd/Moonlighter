// Pure functions for the phone app. No DOM access, so every one of them is unit tested.

const CHECK = "\u2713";
const WARN = "\u26A0";
const CROSS = "\u2715";
const PLAY = "\u25B6";
const CLOCK = "\u23F3";
const STOP = "\u25A0";
const MOON = "\u263E";

const num = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/** 1234 -> "1,234"; 1200000 -> "1.2M". Anything that is not a number gives a dash. */
export function formatTokens(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "\u2013";
  const rounded = Math.round(n);
  if (Math.abs(rounded) >= 1_000_000) {
    const text = (rounded / 1_000_000).toFixed(1);
    return `${text.endsWith(".0") ? text.slice(0, -2) : text}M`;
  }
  return rounded.toLocaleString("en-US");
}

/** The token of a `#pair=<token>` hash, or null. */
export function parsePairHash(hash) {
  if (typeof hash !== "string") return null;
  const match = /^#?pair=([A-Za-z0-9_-]+)$/.exec(hash.trim());
  return match ? match[1] : null;
}

const STATUSES = {
  done: { text: "Done", icon: CHECK, tone: "done" },
  needs_you: { text: "Needs you", icon: WARN, tone: "needs" },
  failed: { text: "Failed", icon: CROSS, tone: "failed" },
  running: { text: "Running", icon: PLAY, tone: "running" },
  waiting: { text: "Waiting", icon: CLOCK, tone: "waiting" },
  finished: { text: "Finished", icon: CHECK, tone: "done" },
  stopped: { text: "Stopped", icon: STOP, tone: "waiting" },
  none: { text: "No night yet", icon: MOON, tone: "waiting" },
};

/** Text, icon and tone for a task or night status. Unknown statuses are shown as text. */
export function statusLabel(status) {
  if (typeof status === "string" && Object.hasOwn(STATUSES, status)) return { ...STATUSES[status] };
  return { text: typeof status === "string" && status ? status : "Unknown", icon: "?", tone: "waiting" };
}

/**
 * Points for the burn-down chart: cumulative estimate and cumulative actual per task, and the budget line.
 * A task without an actual figure has actual null; the actual line skips it.
 */
export function burnSeries(budgetData) {
  const tasks = Array.isArray(budgetData?.tasks) ? budgetData.tasks : [];
  const budget = num(budgetData?.budgetTokens);
  let estimate = 0;
  let actual = 0;
  const points = tasks.map((task, index) => {
    estimate += num(task?.estimatedTokens);
    const known = typeof task?.actualTokens === "number" && Number.isFinite(task.actualTokens);
    if (known) actual += num(task.actualTokens);
    return {
      index: index + 1,
      id: String(task?.id ?? ""),
      title: String(task?.title ?? ""),
      estimate,
      actual: known ? actual : null,
    };
  });
  const max = Math.max(1, budget, estimate, actual);
  return { points, budget, max };
}

/** "3 min ago". An unreadable time gives an empty string. */
export function describeAge(iso, now = Date.now()) {
  const then = typeof iso === "string" || typeof iso === "number" ? Date.parse(String(iso)) : Number.NaN;
  if (Number.isNaN(then) || !Number.isFinite(now)) return "";
  const seconds = Math.floor((now - then) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

/** The top-up action of a needs item: the first action that posts a whole, positive token count to /api/topup. */
export function topupAction(item) {
  const actions = Array.isArray(item?.actions) ? item.actions : [];
  for (const action of actions) {
    const tokens = action?.body?.tokens;
    if (action?.endpoint === "/api/topup" && typeof action.label === "string" && Number.isInteger(tokens) && tokens > 0) {
      return action;
    }
  }
  return null;
}

const QUIET = {
  "night.start": { icon: MOON, text: "Night started", tone: "info", showDetail: false },
  "restart": { icon: PLAY, text: "Crew restarted and picked up the night", tone: "info", showDetail: false },
  "resume": { icon: PLAY, text: "Task resumed", tone: "info", showDetail: true },
  "retry": { icon: "\u21BB", text: "Retrying a task", tone: "needs", showDetail: true },
  "error": { icon: CROSS, text: "Task failed", tone: "failed", showDetail: true },
  "tripwire": { icon: WARN, text: "Tripwire hit, night stopped", tone: "failed", showDetail: true },
  "provider-wait": { icon: CLOCK, text: "Waiting for the AI provider", tone: "waiting", showDetail: true },
  "power-pause": { icon: "\u26A1", text: "Paused to save power", tone: "waiting", showDetail: true },
  "power-resume": { icon: PLAY, text: "Power is back, continuing", tone: "info", showDetail: false },
  "topup-request": { icon: WARN, text: "More tokens requested", tone: "needs", showDetail: false },
  "topup": { icon: CHECK, text: "Top-up approved", tone: "done", showDetail: false },
  "topup-capped": { icon: WARN, text: "Top-up was capped", tone: "needs", showDetail: true },
  "topup-expired": { icon: CLOCK, text: "Top-up request expired", tone: "waiting", showDetail: true },
  "stop": { icon: STOP, text: "Stopped", tone: "waiting", showDetail: false },
  "pull-the-plug": { icon: "\u26A1", text: "Pull-the-plug test", tone: "failed", showDetail: false },
  "instruction": { icon: "\u270E", text: "Note saved in the report", tone: "info", showDetail: false },
};

/** How a ledger event is shown in the timeline, or null when it is hidden (step.start and unknown kinds). */
export function quietEvent(kind) {
  if (typeof kind !== "string" || !Object.hasOwn(QUIET, kind)) return null;
  return { ...QUIET[kind] };
}

/** Cuts text to at most `max` characters, ending in an ellipsis when it was cut. */
export function clampText(text, max) {
  const value = typeof text === "string" ? text : text == null ? "" : String(text);
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  if (value.length <= limit) return value;
  if (limit === 0) return "";
  return `${value.slice(0, limit - 1)}\u2026`;
}
