import { describe, expect, it } from "vitest";

const path = "../public/logic.js";
const L: any = await import(/* @vite-ignore */ path);

const NOW = new Date(2026, 11, 18, 15, 0).getTime();
const at = (daysAgo: number, hour = 12) => new Date(2026, 11, 18 - daysAgo, hour).toISOString();
const session = (id: string, daysAgo: number, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Session ${id}`,
  started_at: at(daysAgo),
  ...extra,
});

describe("history grouping", () => {
  it("groups by day, newest first, and leaves out deleted sessions and empty groups", () => {
    const groups = L.groupHistory(
      [
        session("old", 30),
        session("today-early", 0, { started_at: at(0, 8) }),
        session("yesterday", 1),
        session("gone", 0, { deleted_at: at(0) }),
        session("today-late", 0, { started_at: at(0, 14) }),
        session("week", 5),
        session("edge", 7),
        session("eight", 8),
      ],
      NOW,
    );
    expect(groups.map((g: any) => g.label)).toEqual(["Today", "Yesterday", "Previous 7 days", "Older"]);
    expect(groups[0].items.map((s: any) => s.id)).toEqual(["today-late", "today-early"]);
    expect(groups[2].items.map((s: any) => s.id)).toEqual(["week", "edge"]);
    expect(groups[3].items.map((s: any) => s.id)).toEqual(["eight", "old"]);
  });

  it("returns nothing for no sessions, treats future dates as today and bad dates as old", () => {
    expect(L.groupHistory([], NOW)).toEqual([]);
    expect(L.groupHistory([session("f", -2)], NOW)[0].label).toBe("Today");
    expect(L.groupHistory([{ id: "x", title: "x", started_at: "nope" }], NOW)[0].label).toBe("Older");
  });

  it("filters by title, ignoring case", () => {
    const list = [session("a", 0, { title: "Fix Tests" }), session("b", 0, { title: "Docs" })];
    expect(L.filterSessions(list, "  tests ")).toHaveLength(1);
    expect(L.filterSessions(list, "")).toBe(list);
    expect(L.filterSessions([{ id: "z" }], "q")).toEqual([]);
  });
});

describe("formatting", () => {
  it("shortens titles and emails", () => {
    expect(L.truncate("short", 10)).toBe("short");
    expect(L.truncate("a long title indeed", 8)).toBe("a long…");
    expect(L.truncate(undefined, 8)).toBe("");
    expect(L.shortEmail("me@example.com")).toBe("me@example.com");
    const long = L.shortEmail("someone.with.a.long.name@example.com", 24);
    expect(long.length).toBeLessThanOrEqual(24);
    expect(long.endsWith("@example.com")).toBe(true);
    expect(L.shortEmail("averyveryveryverylongaddresswithnoatsign", 12)).toHaveLength(12);
    expect(L.shortEmail("a@averyveryverylongdomain.example.com", 12)).toHaveLength(12);
    expect(L.shortEmail(null)).toBe("");
  });

  it("formats token counts", () => {
    expect(L.formatTokens(0)).toBe("0");
    expect(L.formatTokens(900)).toBe("900");
    expect(L.formatTokens(1000)).toBe("1K");
    expect(L.formatTokens(250_000)).toBe("250K");
    expect(L.formatTokens(1_234)).toBe("1.2K");
    expect(L.formatTokens(1_200_000)).toBe("1.2M");
    expect(L.formatTokens(6_000_000)).toBe("6M");
    expect(L.formatTokens(999_999)).toBe("1M");
    expect(L.formatTokens(150_000)).toBe("150K");
    expect(L.formatTokens(-5)).toBe("0");
    expect(L.formatTokens(Number.NaN)).toBe("0");
  });

  it("computes usage percentages within 0 to 100", () => {
    expect(L.usagePercent(50, 200)).toBe(25);
    expect(L.usagePercent(500, 200)).toBe(100);
    expect(L.usagePercent(-1, 200)).toBe(0);
    expect(L.usagePercent(10, 0)).toBe(0);
  });

  it("greets by the hour", () => {
    expect(L.greeting(5)).toBe("Good morning");
    expect(L.greeting(11)).toBe("Good morning");
    expect(L.greeting(12)).toBe("Good afternoon");
    expect(L.greeting(17)).toBe("Good afternoon");
    expect(L.greeting(18)).toBe("Good evening");
    expect(L.greeting(2)).toBe("Good evening");
  });

  it("formats times, with the date when it is not today", () => {
    const today = L.formatTime(at(0, 9), NOW);
    const earlier = L.formatTime(at(3, 9), NOW);
    expect(today).toMatch(/\d/);
    expect(earlier.length).toBeGreaterThan(today.length);
    expect(earlier).toContain(",");
    expect(L.formatTime("garbage", NOW)).toBe("");
  });

  it("labels statuses", () => {
    expect(L.statusLabel("running")).toBe("Running");
    expect(L.statusLabel("stopped")).toBe("Stopped");
    expect(L.statusLabel("weird")).toBe("Unknown");
  });
});

describe("validation", () => {
  it("validates prompts", () => {
    expect(L.validatePrompt("  do it  ")).toEqual({ ok: true, text: "do it" });
    expect(L.validatePrompt("   ").ok).toBe(false);
    expect(L.validatePrompt(undefined).ok).toBe(false);
    expect(L.validatePrompt("x".repeat(2000)).ok).toBe(true);
    expect(L.validatePrompt("x".repeat(2001)).ok).toBe(false);
  });

  it("validates titles", () => {
    expect(L.validateTitle(" New ")).toEqual({ ok: true, title: "New" });
    expect(L.validateTitle("  ").ok).toBe(false);
    expect(L.validateTitle("x".repeat(80)).ok).toBe(true);
    expect(L.validateTitle("x".repeat(81)).ok).toBe(false);
  });

  it("validates top-ups from 1 to 10,000,000", () => {
    expect(L.validateTopup("500000")).toEqual({ ok: true, tokens: 500_000 });
    expect(L.validateTopup("1,000")).toEqual({ ok: true, tokens: 1000 });
    expect(L.validateTopup(1)).toEqual({ ok: true, tokens: 1 });
    expect(L.validateTopup("10000000").ok).toBe(true);
    for (const bad of ["0", "10000001", "-5", "1.5", "abc", "", "1e6", "9999999999", null]) {
      expect(L.validateTopup(bad).ok, String(bad)).toBe(false);
    }
  });

  it("shows the counter only near the limit", () => {
    expect(L.counterText(10)).toBe("");
    expect(L.counterText(1800)).toBe("1800 / 2000");
  });

  it("reads the config only when it is complete", () => {
    expect(L.readConfig({ url: " https://a.supabase.co ", anonKey: " k " })).toEqual({ url: "https://a.supabase.co", anonKey: "k" });
    expect(L.readConfig({ url: "", anonKey: "" })).toBeNull();
    expect(L.readConfig({ url: "http://a.test", anonKey: "k" })).toBeNull();
    expect(L.readConfig({ url: "https://a.test", anonKey: "" })).toBeNull();
    expect(L.readConfig(undefined)).toBeNull();
  });
});

describe("connection", () => {
  const base = { online: true, failures: 0, lastOk: NOW - 1000, now: NOW };
  it("is offline, reconnecting, live or connecting", () => {
    expect(L.connectionStatus({ ...base, online: false })).toBe("offline");
    expect(L.connectionStatus({ ...base, failures: 2 })).toBe("reconnecting");
    expect(L.connectionStatus(base)).toBe("live");
    expect(L.connectionStatus({ ...base, lastOk: NOW - 20_000 })).toBe("reconnecting");
    expect(L.connectionStatus({ ...base, lastOk: 0 })).toBe("connecting");
  });

  it("backs off exponentially up to 30 seconds", () => {
    expect(L.backoffDelay(5000, 0)).toBe(5000);
    expect(L.backoffDelay(5000, 1)).toBe(10_000);
    expect(L.backoffDelay(5000, 2)).toBe(20_000);
    expect(L.backoffDelay(5000, 3)).toBe(30_000);
    expect(L.backoffDelay(5000, 50)).toBe(30_000);
  });
});

describe("conversation", () => {
  const ev = (id: number, kind: string, text: string, task_id?: string) => ({ id, kind, text, task_id, ts: at(0, 1) });

  it("parses step and outcome text written by the laptop", () => {
    expect(L.parseTaskEvent(ev(1, "step", 'Task "Fix it" step 3 of 7: tirion', "t1"))).toEqual({ type: "step", title: "Fix it", step: "tirion" });
    expect(L.parseTaskEvent(ev(2, "outcome", 'Task "Fix it" finished: done', "t1"))).toEqual({ type: "outcome", title: "Fix it", status: "done", reason: "" });
    expect(L.parseTaskEvent(ev(3, "outcome", 'Task "Fix it" finished: needs you (unclear spec)', "t1"))).toEqual({
      type: "outcome",
      title: "Fix it",
      status: "needs_you",
      reason: "unclear spec",
    });
    expect(L.parseTaskEvent(ev(4, "outcome", 'Task "Fix it" finished: blocked', "t1")).status).toBe("blocked");
    expect(L.parseTaskEvent(ev(5, "outcome", 'Task "Fix it" finished: something else', "t1")).status).toBe("done");
    expect(L.parseTaskEvent(ev(6, "step", "free text", "t1"))).toBeNull();
    expect(L.parseTaskEvent(ev(7, "note", 'Task "x" step 1 of 7: plan', "t1"))).toBeNull();
  });

  it("builds task blocks whose chips fill in as events arrive", () => {
    const events = [
      ev(1, "system", "Night started with 2 tasks"),
      ev(2, "step", 'Task "A" step 1 of 7: plan', "t1"),
      ev(3, "step", 'Task "A" step 2 of 7: worktree', "t1"),
      ev(4, "note", "A task is being retried after a failed check"),
      ev(5, "step", 'Task "A" step 2 of 7: worktree', "t1"),
      ev(6, "step", 'Task "B" step 1 of 7: plan', "t2"),
    ];
    const blocks = L.buildConversation({ kind: "night", started_at: at(0, 1) }, events);
    expect(blocks.map((b: any) => b.type)).toEqual(["start", "note", "task", "note", "task"]);
    const first = blocks[2];
    expect(first.steps).toEqual(["plan", "worktree"]);
    const chips = L.stepChips(first);
    expect(chips.map((c: any) => c.state)).toEqual(["done", "current", "todo", "todo", "todo", "todo", "todo"]);
    const finished = { ...first, steps: ["plan", "record"], outcome: { status: "done" } };
    expect(L.stepChips(finished).map((c: any) => c.state)).toEqual(Array(7).fill("done"));
    expect(L.stepChips({ steps: [], outcome: null }).every((c: any) => c.state === "todo")).toBe(true);
  });

  it("opens a prompt session with the prompt and records outcomes", () => {
    const blocks = L.buildConversation({ kind: "prompt", title: "Add tests" }, [ev(1, "outcome", 'Task "Add tests" finished: done', "p1")]);
    expect(blocks[0]).toEqual({ type: "prompt", text: "Add tests" });
    expect(blocks[1].outcome.status).toBe("done");
    expect(L.buildConversation(null, [])).toHaveLength(1);
  });
});

describe("escalations", () => {
  const T0 = Date.parse("2026-12-18T21:00:00Z");
  const request = (id: number, extra: Record<string, unknown> = {}, session = "s1") => ({
    id,
    session_id: session,
    ts: "2026-12-18T20:00:00Z",
    kind: "escalation",
    text: JSON.stringify({ type: "topup", needed: 1_200_000, tasks: 3, recommended: 1_250_000, options: [250_000, 500_000, 1_000_000], deadline: "2026-12-18T21:30:00Z", ...extra }),
  });
  const done = (id: number, result = "granted", session = "s1", type = "topup") => ({
    id,
    session_id: session,
    kind: "escalation-done",
    text: JSON.stringify({ type, result }),
  });

  it("parses a request and survives bad text", () => {
    expect(L.parseEscalation(request(4))).toMatchObject({ id: 4, type: "topup", needed: 1_200_000, tasks: 3, recommended: 1_250_000, options: [250_000, 500_000, 1_000_000], deadline: Date.parse("2026-12-18T21:30:00Z") });
    for (const text of ["not json", "[]", "null", "5", '{"type":5}', '{"type":""}', undefined]) {
      expect(L.parseEscalation({ id: 1, text })).toBeNull();
      expect(L.parseEscalationDone({ id: 1, text })).toBeNull();
    }
    const odd = L.parseEscalation({ id: 1, text: '{"type":"topup","needed":-3,"tasks":"x","options":[0,"a"],"recommended":0}' });
    expect(odd).toMatchObject({ needed: 0, tasks: 0, recommended: null, options: L.TOPUP_PRESETS });
    expect(Number.isNaN(odd.deadline)).toBe(true);
    expect(L.parseEscalationDone({ id: 2, text: '{"type":"topup","tokens":"x"}' })).toMatchObject({ result: "", tokens: null });
    expect(L.parseEscalationDone({ id: 2, text: '{"type":"topup","result":"granted","tokens":500000}' })).toMatchObject({ result: "granted", tokens: 500000 });
  });

  it("is open until a later answer of the same type and session, or its deadline", () => {
    const ids = (list: any[]) => list.map((e) => e.id);
    expect(ids(L.openEscalations([request(4)], [], T0))).toEqual([4]);
    expect(L.openEscalations([request(4)], [done(5)], T0)).toEqual([]);
    expect(ids(L.openEscalations([request(4)], [done(3)], T0))).toEqual([4]);
    expect(ids(L.openEscalations([request(4)], [done(5, "granted", "other")], T0))).toEqual([4]);
    expect(ids(L.openEscalations([request(4)], [done(5, "granted", "s1", "other")], T0))).toEqual([4]);
    expect(L.openEscalations([request(4)], [done(5, "expired")], T0)).toEqual([]);
    expect(ids(L.openEscalations([request(4), request(9, {}, "s2"), { id: 7, text: "junk" }], [], T0))).toEqual([9, 4]);
    expect(L.openEscalations([request(4, { deadline: undefined })], [], T0)).toEqual([]);
    expect(L.openEscalations(undefined, undefined, T0)).toEqual([]);
  });

  it("closes at the deadline, except for the grace window", () => {
    const deadline = Date.parse("2026-12-18T21:30:00Z");
    expect(L.openEscalations([request(4)], [], deadline - 1)).toHaveLength(1);
    expect(L.openEscalations([request(4)], [], deadline)).toEqual([]);
    expect(L.openEscalations([request(4)], [], deadline + 1000, 5000)).toHaveLength(1);
    expect(L.openEscalations([request(4)], [], deadline + 6000, 5000)).toEqual([]);
  });

  it("offers the options plus the recommended amount, smallest first, once each", () => {
    expect(L.topupChoices(L.parseEscalation(request(1)))).toEqual([250_000, 500_000, 1_000_000, 1_250_000]);
    expect(L.topupChoices(L.parseEscalation(request(1, { recommended: 500_000 })))).toEqual([250_000, 500_000, 1_000_000]);
    expect(L.topupChoices(L.parseEscalation(request(1, { recommended: null, options: [] })))).toEqual(L.TOPUP_PRESETS);
    expect(L.topupChoices(L.parseEscalation(request(1, { recommended: 99_000_000 })))).toEqual([250_000, 500_000, 1_000_000]);
  });

  it("counts down in minutes, then seconds, then gives up", () => {
    const deadline = T0 + 24 * 60_000;
    expect(L.countdownText(deadline, T0)).toBe("Answer within 24 min");
    expect(L.countdownText(deadline, T0 + 30_000)).toBe("Answer within 24 min");
    expect(L.countdownText(deadline, T0 + 22 * 60_000 + 1000)).toBe("Answer within 2 min");
    expect(L.countdownText(deadline, deadline - 59_000)).toBe("Answer within 59 s");
    expect(L.countdownText(deadline, deadline - 45_000)).toBe("Answer within 45 s");
    expect(L.countdownText(T0 + 60 * 60_000, T0)).toBe("Answer within 1 h");
    expect(L.countdownText(T0 + 65 * 60_000, T0)).toBe("Answer within 1 h 5 min");
    expect(L.countdownText(deadline, deadline)).toBe(L.EXPIRED_TEXT);
    expect(L.countdownText(deadline, deadline + 5)).toBe("No answer in time, the crew will wrap up");
    expect(L.countdownText(Number.NaN, T0)).toBe(L.EXPIRED_TEXT);
  });

  const outcome = (id: number, title: string, reason: string, extra: Record<string, unknown> = {}) => ({
    id,
    kind: "outcome",
    session_id: "s1",
    task_id: `t${id}`,
    ts: "2026-12-18T20:00:00Z",
    text: `Task "${title}" finished: needs you (${reason})`,
    ...extra,
  });

  it("lists needs-you outcomes newest first, shortens reasons and skips dismissed or other rows", () => {
    const long = "x".repeat(300);
    const rows = [
      outcome(1, "Old", "why"),
      outcome(3, "Long", long),
      { ...outcome(4, "Fine", ""), text: 'Task "Fine" finished: done' },
      { ...outcome(5, "Note", "needs you"), kind: "note" },
      { id: 6, kind: "outcome", text: "needs you but not a task line" },
      outcome(2, "Mid", "because"),
    ];
    const tasks = L.needsYouTasks(rows);
    expect(tasks.map((t: any) => t.id)).toEqual([3, 2, 1]);
    expect(tasks[0].reason).toHaveLength(160);
    expect(tasks[0].reason.endsWith("…")).toBe(true);
    expect(tasks[1]).toMatchObject({ title: "Mid", reason: "because", taskId: "t2", session_id: "s1" });
    expect(L.needsYouTasks(rows, [3, 1]).map((t: any) => t.id)).toEqual([2]);
    expect(L.needsYouTasks(undefined)).toEqual([]);
  });

  it("counts what needs you and puts it in the page title", () => {
    expect(L.needsCount([1, 2], [3])).toBe(3);
    expect(L.needsCount([], [])).toBe(0);
    expect(L.pageTitle(0)).toBe("Moonlighter");
    expect(L.pageTitle(2)).toBe("(2) Moonlighter");
  });

  it("turns escalation rows into readable timeline lines", () => {
    expect(L.escalationLine(request(1))).toBe("Asked you for a top-up of about 1.2M tokens");
    expect(L.escalationLine({ kind: "escalation", text: JSON.stringify({ type: "other" }) })).toBe("Asked for your decision");
    expect(L.escalationLine({ kind: "escalation", text: "{bad" })).toBe("Asked for your decision");
    const line = (body: unknown) => L.escalationLine({ kind: "escalation-done", text: JSON.stringify(body) });
    expect(line({ type: "topup", result: "granted", tokens: 500_000 })).toBe("Top-up approved: 500K tokens");
    expect(line({ type: "topup", result: "granted" })).toBe("Top-up approved");
    expect(line({ type: "topup", result: "expired" })).toBe("No top-up arrived in time");
    expect(line({ type: "topup", result: "capped" })).toBe("Top-up capped by the night's limit");
    expect(line({ type: "topup", result: "odd" })).toBe("A top-up request was settled");
    expect(line({ type: "other" })).toBe("A decision was settled");
    expect(L.escalationLine({ kind: "escalation-done", text: "junk" })).toBe("A decision was settled");
    expect(L.escalationLine({ kind: "note", text: "x" })).toBeNull();
    expect(L.escalationLine(undefined)).toBeNull();
  });

  it("shows escalation rows in a conversation as system lines, and unknown kinds as plain text", () => {
    const blocks = L.buildConversation({ kind: "night" }, [
      { ...request(1), task_id: null },
      { ...done(2), task_id: null, text: JSON.stringify({ type: "topup", result: "expired" }) },
      { id: 3, kind: "mystery", task_id: null, text: "plain words" },
    ]);
    expect(blocks.slice(1).map((b: any) => [b.kind, b.text])).toEqual([
      ["system", "Asked you for a top-up of about 1.2M tokens"],
      ["system", "No top-up arrived in time"],
      ["mystery", "plain words"],
    ]);
  });
});

describe("ask helpers", () => {
  it("validates a question: 1 to 500 characters once trimmed", () => {
    expect(L.validateQuestion("  hi  ")).toEqual({ ok: true, text: "hi" });
    expect(L.validateQuestion("   ").ok).toBe(false);
    expect(L.validateQuestion(undefined).ok).toBe(false);
    expect(L.validateQuestion("q".repeat(500)).ok).toBe(true);
    const long = L.validateQuestion("q".repeat(501));
    expect(long.ok).toBe(false);
    expect(long.error).toContain("500");
  });

  it("builds the request body and leaves out an empty session id", () => {
    expect(L.buildAskBody("  What now? ", "abc")).toEqual({ question: "What now?", sessionId: "abc" });
    expect(L.buildAskBody("What now?", null)).toEqual({ question: "What now?" });
    expect(L.buildAskBody("What now?", "")).toEqual({ question: "What now?" });
  });

  it("maps an error status to a short message", () => {
    expect(L.askErrorMessage(0)).toBe("Can't reach the server");
    expect(L.askErrorMessage(401)).toContain("Sign in again");
    expect(L.askErrorMessage(429)).toContain("wait a minute");
    expect(L.askErrorMessage(500)).toBe("Ask is not configured");
    expect(L.askErrorMessage(502)).toBe("The assistant could not answer right now");
    expect(L.askErrorMessage(418)).toBe("The assistant could not answer right now");
  });

  it("remembers the mode, with Ask as the default", () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    expect(L.readAskMode(storage)).toBe("ask");
    L.writeAskMode(storage, "task");
    expect(L.readAskMode(storage)).toBe("task");
    L.writeAskMode(storage, "nonsense");
    expect(L.readAskMode(storage)).toBe("task");
    data.set(L.ASK_MODE_KEY, "junk");
    expect(L.readAskMode(storage)).toBe("ask");
  });

  it("survives storage that throws", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    expect(L.readAskMode(broken)).toBe("ask");
    expect(() => L.writeAskMode(broken, "task")).not.toThrow();
  });

  it("keeps the newest messages and scales the counter to the limit", () => {
    const many = Array.from({ length: 50 }, (_, i) => i);
    expect(L.trimAskMessages(many)).toHaveLength(40);
    expect(L.trimAskMessages(many)[0]).toBe(10);
    expect(L.trimAskMessages([1, 2])).toEqual([1, 2]);
    expect(L.counterText(449, 500)).toBe("");
    expect(L.counterText(450, 500)).toBe("450 / 500");
    expect(L.counterText(1800)).toBe("1800 / 2000");
  });
});
