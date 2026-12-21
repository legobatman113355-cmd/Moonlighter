// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as any).__MOONLIGHTER_TEST__ = true;
const appPath = "../public/app.js";
const { createApp }: any = await import(/* @vite-ignore */ appPath);
const logicPath = "../public/logic.js";
const { deriveBuild, instructionText, safeUrl, buildConversation }: any = await import(/* @vite-ignore */ logicPath);
const supabasePath = "../public/supabase.js";
const { SESSION_KEY }: any = await import(/* @vite-ignore */ supabasePath);

const doc = (globalThis as any).document;
const $ = (selector: string): any => doc.querySelector(selector);
const $$ = (selector: string): any[] => [...doc.querySelectorAll(selector)];

const EVIL = "<img src=x onerror=alert(1)>";
const CONFIG = { url: "https://proj.supabase.co", anonKey: "anon-key" };
const NOW = new Date(2026, 11, 20, 22, 0);

const memory = new Map<string, string>();
const storage = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => void memory.set(key, value),
  removeItem: (key: string) => void memory.delete(key),
  clear: () => memory.clear(),
};

let id = 0;
const build = (body: Record<string, unknown>, taskId: string | null = null) => ({
  id: ++id,
  session_id: "s1",
  ts: NOW.toISOString(),
  kind: "build",
  task_id: taskId,
  text: JSON.stringify(body),
});
const stage = (name: string, state: string, url = "", detail = "") => build({ type: "stage", stage: name, state, url, detail });
const milestone = (task: string, title: string, state = "pending") => build({ type: "milestone", state, title }, task);
const step = (task: string, title: string) => ({
  id: ++id,
  session_id: "s1",
  ts: NOW.toISOString(),
  kind: "step",
  task_id: task,
  text: `Task "${title}" step 3 of 7: tirion`,
});
const outcome = (task: string, title: string, result: string) => ({
  id: ++id,
  session_id: "s1",
  ts: NOW.toISOString(),
  kind: "outcome",
  task_id: task,
  text: `Task "${title}" finished: ${result}`,
});

const plan = (title = "Auth") => [
  milestone("m-m1", title),
  milestone("m-m2", "Dashboard"),
  stage("supabase", "pending"),
  stage("render", "pending"),
  stage("vercel", "pending"),
  stage("smoke", "pending"),
];

describe("deriveBuild", () => {
  it("is not a build without build rows", () => {
    expect(deriveBuild([]).isBuild).toBe(false);
    expect(deriveBuild([step("t1", "Fix")]).isBuild).toBe(false);
  });

  it("orders the four stages and the milestones, and follows each milestone's steps and outcome", () => {
    const view = deriveBuild([...plan(), step("m-m1", "Auth"), outcome("m-m1", "Auth", "done"), step("m-m2", "Dashboard")]);
    expect(view.stages.map((s: any) => s.name)).toEqual(["supabase", "render", "vercel", "smoke"]);
    expect(view.milestones.map((m: any) => [m.label, m.state])).toEqual([["M1", "done"], ["M2", "running"]]);
    expect(view.current.label).toBe("M2");
  });

  it("maps needs you, a dependency skip, parked and paused", () => {
    const view = deriveBuild([
      ...plan(),
      outcome("m-m1", "Auth", "needs you (acceptance failed)"),
      outcome("m-m2", "Dashboard", "needs you (skipped: M1 did not finish)"),
      build({ type: "control", paused: true }),
    ]);
    expect(view.milestones.map((m: any) => m.state)).toEqual(["needs_you", "skipped"]);
    expect(view.paused).toBe(true);
    const parked = deriveBuild([...plan(), milestone("m-m1", "Auth", "parked")]);
    expect(parked.milestones[0].state).toBe("parked");
  });

  it("shows https urls only, and a waiting approval makes the stage need you until it is answered", () => {
    const waiting = deriveBuild([...plan(), stage("render", "done", "https://api.example.com", "created"), stage("vercel", "pending"), build({ type: "approval", stage: "vercel", state: "waiting" })]);
    expect(waiting.urls).toEqual([{ stage: "render", url: "https://api.example.com" }]);
    expect(waiting.stages[2]).toMatchObject({ name: "vercel", state: "needs_you", waiting: true });
    expect(waiting.approvals).toEqual(["vercel"]);
    const answered = deriveBuild([...plan(), build({ type: "approval", stage: "vercel", state: "waiting" }), build({ type: "approval", stage: "vercel", state: "approve" })]);
    expect(answered.approvals).toEqual([]);
    expect(safeUrl("javascript:alert(1)")).toBe("");
    expect(safeUrl("http://x.test")).toBe("");
    expect(deriveBuild([...plan(), stage("render", "done", "javascript:alert(1)")]).urls).toEqual([]);
  });

  it("ignores build rows it cannot read", () => {
    const bad = { ...build({}), text: "not json" };
    expect(deriveBuild([bad]).isBuild).toBe(false);
  });

  it("keeps build rows out of the chat", () => {
    const blocks = buildConversation({ kind: "night", started_at: NOW.toISOString() }, plan());
    expect(blocks).toHaveLength(1);
  });
});

describe("instructionText", () => {
  it("makes only the text forms the replan parser accepts", () => {
    expect(instructionText("skip", "m3")).toBe("skip M3");
    expect(instructionText("retry", "M3")).toBe("retry M3");
    expect(instructionText("pause")).toBe("pause");
    expect(instructionText("resume")).toBe("resume");
    expect(instructionText("skip", "M3; stop")).toBeNull();
    expect(instructionText("skip", "")).toBeNull();
    expect(instructionText("delete", "M3")).toBeNull();
  });
});

// ---- the screen -------------------------------------------------------------------------------

function fakeServer(events: any[]) {
  const db: Record<string, any[]> = {
    sessions: [{ id: "s1", title: "Build night", kind: "night", status: "running", budget_tokens: 6_000_000, tokens_used: 1_500_000, tasks_done: 0, tasks_needs_you: 0, started_at: NOW.toISOString(), ended_at: null, deleted_at: null }],
    events,
    commands: [],
  };
  const posts: any[] = [];
  return {
    posts,
    async fetch(url: string, init: any) {
      const parsed = new URL(url);
      const table = parsed.pathname.replace("/rest/v1/", "");
      const body = init.body ? JSON.parse(init.body) : undefined;
      if (init.method === "POST") {
        posts.push({ table, body });
        const row = { id: `c${posts.length}`, status: "pending", note: null, created_at: NOW.toISOString(), ...body };
        db[table]?.push(row);
        return { status: 200, text: async () => JSON.stringify([row]) };
      }
      const query = Object.fromEntries(parsed.searchParams);
      const rows = (db[table] ?? []).filter((row) => Object.entries(query).every(([key, value]) => (value.startsWith("eq.") ? String(row[key]) === value.slice(3) : value.startsWith("gt.") ? Number(row[key]) > Number(value.slice(3)) : true)));
      return { status: 200, text: async () => JSON.stringify(rows) };
    },
  };
}

const apps: any[] = [];
const settle = async () => {
  for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(0);
};

async function openBuild(events: any[]) {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  storage.clear();
  storage.setItem("moonlighter.askMode", "task");
  storage.setItem(SESSION_KEY, JSON.stringify({ accessToken: "A", refreshToken: "R", expiresAt: Date.now() + 3_600_000, email: "someone@example.com" }));
  doc.body.innerHTML = '<div id="root"></div><div id="toasts" role="status" aria-live="polite"></div>';
  const server = fakeServer(events);
  const app = createApp({ config: CONFIG, storage, fetch: server.fetch, now: () => Date.now(), compact: () => false });
  apps.push(app);
  app.start();
  await settle();
  $('[data-nav="build"]').click();
  await settle();
  return server;
}

afterEach(() => {
  for (const app of apps.splice(0)) app.destroy();
  vi.useRealTimers();
});

const buttonNamed = (label: string) => $$("button").find((b) => b.getAttribute("aria-label") === label);

describe("the Build screen", () => {
  it("lists the stages and milestones with their states, live urls, current milestone and tokens", async () => {
    await openBuild([...plan(), stage("supabase", "done", "https://abc.supabase.co", "created db"), step("m-m1", "Auth")]);
    expect($("h1").textContent).toBe("Build");
    const stages = $$('[aria-label="Stages"] .build-item');
    expect(stages.map((n) => n.querySelector(".build-name").textContent)).toEqual(["Supabase", "Render", "Vercel", "Smoke tests"]);
    expect(stages.map((n) => n.querySelector(".bstate").textContent)).toEqual(["Done", "Pending", "Pending", "Pending"]);
    expect($("a.build-link").getAttribute("href")).toBe("https://abc.supabase.co");
    expect($("a.build-link").getAttribute("rel")).toBe("noopener noreferrer");
    const milestones = $$('[aria-label="Milestones"] .build-item');
    expect(milestones.map((n) => n.querySelector(".bstate").textContent)).toEqual(["Running", "Pending"]);
    expect($(".build-summary").textContent).toContain("Current: M1 Auth");
    expect($(".build-summary").textContent).toContain("1.5M of 6M tokens");
  });

  it("renders a malicious milestone title, reason and detail as text only", async () => {
    await openBuild([...plan(EVIL), outcome("m-m1", EVIL, `needs you (${EVIL})`), stage("render", "needs_you", "", EVIL)]);
    expect($$(".build-item .build-name").some((n) => n.textContent === EVIL)).toBe(true);
    expect($$(".build-note").some((n) => n.textContent.includes(EVIL))).toBe(true);
    expect($$("img")).toHaveLength(0);
    expect($(".build [onerror]")).toBeNull();
  });

  it("shows working Approve and Reject buttons for a stage that waits, and posts the cloud commands", async () => {
    const server = await openBuild([...plan(), build({ type: "approval", stage: "render", state: "waiting" })]);
    expect($('[aria-label="Stages"] .is-waiting .bstate').textContent).toBe("Needs you");
    buttonNamed("Approve Render").click();
    await settle();
    buttonNamed("Reject Render").click();
    await settle();
    const commands = server.posts.filter((p) => p.table === "commands").map((p) => p.body);
    expect(commands).toEqual([
      { type: "approve", payload: { stage: "render" } },
      { type: "reject", payload: { stage: "render" } },
    ]);
  });

  it("has no approval buttons when nothing waits", async () => {
    await openBuild(plan());
    expect(buttonNamed("Approve Render")).toBeUndefined();
  });

  it("posts skip, retry, pause and resume as the parser's text forms", async () => {
    const server = await openBuild([...plan(), outcome("m-m1", "Auth", "needs you (failed)")]);
    buttonNamed("Skip M1").click();
    await settle();
    buttonNamed("Retry M1").click();
    await settle();
    buttonNamed("Pause the build").click();
    await settle();
    buttonNamed("Resume the build").click();
    await settle();
    const texts = server.posts.filter((p) => p.table === "commands").map((p) => [p.body.type, p.body.payload.text]);
    expect(texts).toEqual([
      ["instruction", "skip M1"],
      ["instruction", "retry M1"],
      ["instruction", "pause"],
      ["instruction", "resume"],
    ]);
  });
});
