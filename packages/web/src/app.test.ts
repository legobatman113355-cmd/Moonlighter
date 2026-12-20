// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as any).__MOONLIGHTER_TEST__ = true;
const path = "../public/app.js";
const { createApp, confirmDialog, registerServiceWorker }: any = await import(/* @vite-ignore */ path);
const storePath = "../public/store.js";
const { SIDEBAR_KEY, THEME_KEY, errorMessage }: any = await import(/* @vite-ignore */ storePath);
const supabasePath = "../public/supabase.js";
const { SESSION_KEY }: any = await import(/* @vite-ignore */ supabasePath);

const doc = (globalThis as any).document;
const win = (globalThis as any).window;
const $ = (selector: string): any => doc.querySelector(selector);
const $$ = (selector: string): any[] => [...doc.querySelectorAll(selector)];
const text = (selector: string): string => $(selector)?.textContent ?? "";

const memory = new Map<string, string>();
const storage = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => void memory.set(key, value),
  removeItem: (key: string) => void memory.delete(key),
  clear: () => memory.clear(),
};

const EVIL = "<img src=x onerror=alert(1)>";
const CONFIG = { url: "https://proj.supabase.co", anonKey: "anon-key" };
const NOW = new Date(2026, 11, 18, 21, 30);
const iso = (daysAgo: number, hour = 12) => new Date(2026, 11, 18 - daysAgo, hour).toISOString();

const session = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Title ${id}`,
  kind: "night",
  status: "done",
  budget_tokens: 6_000_000,
  tokens_used: 1_200_000,
  tasks_done: 2,
  tasks_needs_you: 0,
  started_at: iso(0, 9),
  ended_at: null,
  deleted_at: null,
  ...extra,
});

interface Req {
  method: string;
  table: string;
  query: Record<string, string>;
  body: any;
}

function fakeServer(seed: { sessions?: any[]; events?: any[]; commands?: any[] } = {}) {
  const db = { sessions: seed.sessions ?? [], events: seed.events ?? [], commands: seed.commands ?? [] } as Record<string, any[]>;
  const requests: Req[] = [];
  let seq = 0;
  const server = {
    db,
    requests,
    fail: null as null | ((request: Req) => number | "network" | null),
    only: (method: string, table?: string) => requests.filter((r) => r.method === method && (table === undefined || r.table === table)),
    async fetch(url: string, init: any) {
      const parsed = new URL(url);
      const table = parsed.pathname.startsWith("/auth/") ? "auth" : parsed.pathname.replace("/rest/v1/", "");
      const request: Req = { method: init.method, table, query: Object.fromEntries(parsed.searchParams), body: init.body ? JSON.parse(init.body) : undefined };
      requests.push(request);
      const failure = server.fail?.(request) ?? null;
      if (failure === "network") throw new Error("network down");
      if (failure !== null) return { status: failure, text: async () => "" };
      if (table === "auth") {
        const ok = request.query.grant_type === "refresh_token" || request.body.password === "pw";
        const body = ok ? { access_token: "A", refresh_token: "R", expires_in: 3600, user: { email: request.body.email ?? "someone@example.com" } } : { error: "invalid" };
        return { status: ok ? 200 : 400, text: async () => JSON.stringify(body) };
      }
      return { status: 200, text: async () => JSON.stringify(server.rest(request)) };
    },
    rest(request: Req): unknown {
      const rows = db[request.table] ?? [];
      const matching = rows.filter((row) =>
        Object.entries(request.query).every(([key, value]) => {
          if (["select", "order", "limit"].includes(key)) return true;
          if (value.startsWith("eq.")) return String(row[key]) === value.slice(3);
          if (value.startsWith("gt.")) return Number(row[key]) > Number(value.slice(3));
          if (value === "is.null") return row[key] === null || row[key] === undefined;
          return true;
        }),
      );
      if (request.method === "PATCH") {
        for (const row of matching) Object.assign(row, request.body);
        return matching;
      }
      if (request.method === "POST") {
        const added = (Array.isArray(request.body) ? request.body : [request.body]).map((row: any) => {
          seq++;
          const base = request.table === "commands" ? { id: `c${seq}`, status: "pending", note: null, created_at: new Date(NOW.getTime() + seq).toISOString() } : { id: seq };
          return { ...base, ...row };
        });
        rows.push(...added);
        return added;
      }
      const [field, direction] = (request.query.order ?? "id.asc").split(".");
      const sign = direction === "desc" ? -1 : 1;
      const compare = (a: any, b: any) => (a[field!] === b[field!] ? 0 : a[field!] > b[field!] ? sign : -sign);
      const sorted = [...matching].sort(compare);
      return request.query.limit ? sorted.slice(0, Number(request.query.limit)) : sorted;
    },
  };
  return server;
}

const apps: any[] = [];
const settle = async () => {
  for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(0);
};
const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
};

interface Boot {
  signedIn?: boolean;
  compact?: boolean;
  keep?: boolean;
  seed?: Parameters<typeof fakeServer>[0];
  server?: ReturnType<typeof fakeServer>;
  askMode?: string;
  fetch?: (url: string, init: any) => Promise<any>;
}

async function boot(options: Boot = {}) {
  const server = options.server ?? fakeServer(options.seed);
  if (!options.keep) {
    storage.clear();
    storage.setItem("moonlighter.askMode", options.askMode ?? "task");
  }
  if (options.signedIn !== false) {
    storage.setItem(SESSION_KEY, JSON.stringify({ accessToken: "A", refreshToken: "R", expiresAt: Date.now() + 3_600_000, email: "someone@example.com" }));
  }
  doc.body.innerHTML = '<div id="root"></div><div id="toasts" role="status" aria-live="polite"></div>';
  const app = createApp({ config: CONFIG, storage, fetch: options.fetch ?? server.fetch, now: () => Date.now(), compact: () => options.compact === true });
  apps.push(app);
  app.start();
  await settle();
  return { app, server };
}

const press = (target: any, key: string, init: Record<string, unknown> = {}) => {
  const event = new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};
const type = (input: any, value: string) => {
  input.value = value;
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
};
const rowOf = (id: string) => $(`.row[data-id="${id}"]`);

afterEach(() => {
  for (const app of apps.splice(0)) app.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
  storage.clear();
  doc.body.innerHTML = "";
  doc.documentElement.removeAttribute("data-theme");
});

const fakeNow = () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
};

describe("setup and sign-in", () => {
  it("shows a clear message when config.js is missing", () => {
    fakeNow();
    doc.body.innerHTML = '<div id="root"></div><div id="toasts"></div>';
    const app = createApp({ config: undefined, storage });
    apps.push(app);
    expect(text("h1")).toBe("Setup needed");
    expect(text("#root")).toContain("config.js");
    expect($("#email")).toBeNull();
    app.start();
    app.destroy();
  });

  it("renders a labelled sign-in form and no app shell", async () => {
    fakeNow();
    await boot({ signedIn: false });
    expect(text("h1")).toBe("Moonlighter");
    expect($('label[for="email"]')).not.toBeNull();
    expect($('label[for="password"]')).not.toBeNull();
    expect($("#email").getAttribute("autocomplete")).toBe("username");
    expect($("#password").getAttribute("autocomplete")).toBe("current-password");
    expect($$("button[type=submit]")).toHaveLength(1);
    expect($("nav")).toBeNull();
  });

  it("shows and hides the password", async () => {
    fakeNow();
    await boot({ signedIn: false });
    $(".reveal").click();
    expect($("#password").getAttribute("type")).toBe("text");
    expect($(".reveal").getAttribute("aria-label")).toBe("Hide password");
    $(".reveal").click();
    expect($("#password").getAttribute("type")).toBe("password");
  });

  it("asks for both fields, then reports a wrong password and an unreachable server", async () => {
    fakeNow();
    const { server } = await boot({ signedIn: false });
    $(".auth-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    expect(text(".form-error")).toBe("Enter your email and password");
    expect(server.requests).toHaveLength(0);

    $("#email").value = "me@example.com";
    $("#password").value = "nope";
    $(".auth-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    expect(text(".form-error")).toBe("Wrong email or password");

    server.fail = () => "network";
    $(".auth-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    expect(text(".form-error")).toBe("Can't reach the server");
    expect(storage.getItem(SESSION_KEY)).toBeNull();
    expect(JSON.stringify([...server.requests])).toContain("nope");
    expect(text("#root")).not.toContain("nope");
  });

  it("signs in, keeps only tokens, shows the shell, and signs out again", async () => {
    fakeNow();
    const { server } = await boot({ signedIn: false, seed: { sessions: [session("s1")] } });
    $("#email").value = "me@example.com";
    $("#password").value = "pw";
    $(".auth-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    expect($("nav#sidebar")).not.toBeNull();
    expect($("main")).not.toBeNull();
    expect(text(".who")).toBe("me@example.com");
    expect(text(".row-title")).toBe("Title s1");
    const stored = storage.getItem(SESSION_KEY);
    expect(stored).toContain("accessToken");
    expect(stored).not.toContain("pw\"");

    $(".sidebar-foot .btn-quiet").click();
    await settle();
    expect($("#email")).not.toBeNull();
    expect(storage.getItem(SESSION_KEY)).toBeNull();
    const before = server.requests.length;
    await advance(30_000);
    expect(server.requests.length).toBe(before);
    expect($$(".toast")).toHaveLength(0);
  });

  it("goes back to sign-in when the server ends the session", async () => {
    fakeNow();
    const { server } = await boot({ seed: { sessions: [session("s1")] } });
    expect($("nav")).not.toBeNull();
    server.fail = (r) => (r.table === "auth" ? 400 : 401);
    await advance(5000);
    expect($("#email")).not.toBeNull();
    expect(text("#toasts")).toContain("signed out");
    expect(storage.getItem(SESSION_KEY)).toBeNull();
  });
});

describe("sidebar", () => {
  const seed = () => ({
    sessions: [
      session("run", { status: "running", title: "Tonight's run", started_at: iso(0, 20) }),
      session("today", { started_at: iso(0, 8) }),
      session("yest", { started_at: iso(1) }),
      session("week", { started_at: iso(4) }),
      session("old", { started_at: iso(20), title: "Ancient" }),
      session("gone", { started_at: iso(0, 10), deleted_at: iso(0, 11), title: "Deleted one" }),
    ],
  });

  it("groups history, hides deleted sessions and shows Tonight and Budget", async () => {
    fakeNow();
    await boot({ seed: seed() });
    expect($$(".group-title").map((n) => n.textContent)).toEqual(["Today", "Yesterday", "Previous 7 days", "Older"]);
    expect($$(".row-title").map((n) => n.textContent)).toEqual(["Tonight's run", "Title today", "Title yest", "Title week", "Ancient"]);
    expect(text("#sidebar")).not.toContain("Deleted one");
    expect(text('[data-nav="tonight"]')).toContain("Tonight's run");
    expect($('[data-nav="tonight"] .pulse-dot').classList.contains("is-live")).toBe(true);
    expect(text('[data-nav="budget"]')).toContain("1.2M of 6M");
    expect($(".row-main .status-running").getAttribute("aria-label")).toBe("Running");
    expect($("nav").getAttribute("aria-label")).toBe("Sessions");
  });

  it("says Idle when nothing runs and lists nothing for an empty account", async () => {
    fakeNow();
    await boot();
    expect(text('[data-nav="tonight"]')).toContain("Idle");
    expect(text(".empty")).toBe("No sessions yet");
    expect(text('[data-nav="budget"]')).toContain("No budget yet");
  });

  it("filters history by title as you type", async () => {
    fakeNow();
    await boot({ seed: seed() });
    type($(".search"), "anc");
    expect($$(".row-title").map((n) => n.textContent)).toEqual(["Ancient"]);
    type($(".search"), "zzz");
    expect(text(".empty")).toBe("No sessions match your search");
    type($(".search"), "");
    expect($$(".row")).toHaveLength(5);
  });

  it("opens a session from a row and marks it current", async () => {
    fakeNow();
    await boot({ seed: seed() });
    $('.row[data-id="yest"] .row-main').click();
    await settle();
    expect(rowOf("yest").classList.contains("is-active")).toBe(true);
    expect($('.row[data-id="yest"] .row-main').getAttribute("aria-current")).toBe("page");
    expect(text(".title-btn")).toBe("Title yest");
  });

  it("slides in and out, remembers the choice, and toggles with Ctrl+B", async () => {
    fakeNow();
    await boot();
    const toggle = $("button[aria-controls=sidebar]");
    expect($(".shell").getAttribute("data-sidebar")).toBe("open");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    expect($(".shell").getAttribute("data-sidebar")).toBe("closed");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(storage.getItem(SIDEBAR_KEY)).toBe("closed");

    apps.pop().destroy();
    await boot({ keep: true });
    expect($(".shell").getAttribute("data-sidebar")).toBe("closed");
    press(doc, "b", { ctrlKey: true });
    expect($(".shell").getAttribute("data-sidebar")).toBe("open");
    expect(storage.getItem(SIDEBAR_KEY)).toBe("open");
  });

  it("is a drawer on small screens: closed at first, closes on scrim, Escape and navigation, never remembered", async () => {
    fakeNow();
    await boot({ compact: true, seed: seed() });
    const shell = $(".shell");
    expect(shell.getAttribute("data-sidebar")).toBe("closed");
    $("button[aria-controls=sidebar]").click();
    expect(shell.getAttribute("data-sidebar")).toBe("open");
    expect(doc.activeElement).toBe($(".new-session"));
    $(".scrim").click();
    expect(shell.getAttribute("data-sidebar")).toBe("closed");
    expect(doc.activeElement).toBe($("button[aria-controls=sidebar]"));

    $("button[aria-controls=sidebar]").click();
    press(doc, "Escape");
    expect(shell.getAttribute("data-sidebar")).toBe("closed");

    $("button[aria-controls=sidebar]").click();
    $('.row[data-id="today"] .row-main').click();
    await settle();
    expect(shell.getAttribute("data-sidebar")).toBe("closed");
    expect(storage.getItem(SIDEBAR_KEY)).toBeNull();
  });

  it("Ctrl+K focuses search (opening the sidebar) and Ctrl+Shift+O starts a new session", async () => {
    fakeNow();
    await boot({ seed: seed() });
    $("button[aria-controls=sidebar]").click();
    press(doc, "k", { ctrlKey: true });
    expect($(".shell").getAttribute("data-sidebar")).toBe("open");
    expect(doc.activeElement).toBe($(".search"));
    $('.row[data-id="today"] .row-main').click();
    await settle();
    press(doc, "O", { ctrlKey: true, shiftKey: true });
    await settle();
    expect($(".greeting")).not.toBeNull();
    expect(doc.activeElement).toBe($(".composer-input"));
  });

  it("switches theme by hand and remembers it", async () => {
    fakeNow();
    await boot();
    $(".sidebar-foot .icon-btn").click();
    expect(doc.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(storage.getItem(THEME_KEY)).toBe("dark");
    expect($(".sidebar-foot .icon-btn").getAttribute("aria-label")).toBe("Switch to light theme");
    $(".sidebar-foot .icon-btn").click();
    expect(doc.documentElement.getAttribute("data-theme")).toBe("light");
  });
});

describe("rename and delete", () => {
  const seed = () => ({ sessions: [session("s1", { title: "First" }), session("s2", { title: "Second", started_at: iso(0, 8) })] });
  const openMenu = (id: string) => $(`[data-menu-btn="${id}"]`).click();
  const startRename = (id: string) => {
    openMenu(id);
    expect($(`[data-menu-btn="${id}"]`).getAttribute("aria-expanded")).toBe("true");
    $(".menu-item").click();
  };

  it("offers Rename and Delete in a menu that Escape and outside clicks close", async () => {
    fakeNow();
    await boot({ seed: seed() });
    openMenu("s1");
    expect($$(".menu-item").map((n) => n.textContent)).toEqual(["Rename", "Delete"]);
    expect($(".menu").getAttribute("role")).toBe("menu");
    press(doc, "Escape");
    expect($(".menu")).toBeNull();
    expect(doc.activeElement).toBe($('[data-menu-btn="s1"]'));
    openMenu("s1");
    doc.body.click();
    expect($(".menu")).toBeNull();
  });

  it("renames with Enter and PATCHes the title", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    startRename("s1");
    const input = $(".title-input");
    expect(doc.activeElement).toBe(input);
    expect(input.getAttribute("maxlength")).toBe("80");
    input.value = "  Renamed  ";
    press(input, "Enter");
    await settle();
    const patch = server.only("PATCH", "sessions")[0]!;
    expect(patch.query).toEqual({ id: "eq.s1" });
    expect(patch.body).toEqual({ title: "Renamed" });
    expect($$(".row-title").map((n) => n.textContent)).toContain("Renamed");
    expect($(".title-input")).toBeNull();
  });

  it("refuses an empty title and keeps the editor open", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    startRename("s1");
    $(".title-input").value = "   ";
    press($(".title-input"), "Enter");
    await settle();
    expect(server.only("PATCH")).toHaveLength(0);
    expect($(".title-input")).not.toBeNull();
    expect(text("#toasts")).toContain("A title can't be empty");
  });

  it("cancels with Escape and on blur without sending anything", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    startRename("s1");
    press($(".title-input"), "Escape");
    expect($(".title-input")).toBeNull();
    expect(text(".row-title")).toBe("First");
    startRename("s1");
    $(".title-input").dispatchEvent(new win.Event("blur"));
    expect($(".title-input")).toBeNull();
    expect(server.only("PATCH")).toHaveLength(0);
  });

  it("puts the old title back and says so when the rename fails", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    server.fail = (r) => (r.method === "PATCH" ? 500 : null);
    startRename("s1");
    $(".title-input").value = "Nope";
    press($(".title-input"), "Enter");
    await settle();
    expect($$(".row-title").map((n) => n.textContent)).toEqual(["First", "Second"]);
    expect(text("#toasts")).toContain("Couldn't rename");
  });

  it("renames from the header of the open session", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    $('.row[data-id="s1"] .row-main').click();
    await settle();
    $(".title-btn").click();
    expect(doc.activeElement).toBe($(".top-title .title-input"));
    $(".top-title .title-input").value = "From header";
    press($(".top-title .title-input"), "Enter");
    await settle();
    expect(server.only("PATCH")[0]!.body).toEqual({ title: "From header" });
    expect(text(".title-btn")).toBe("From header");
  });

  it("asks before deleting, then soft-deletes with a PATCH and never a DELETE", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    openMenu("s1");
    $(".menu-item.is-danger").click();
    const dialog = $(".modal");
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain("Delete this session?");
    expect(dialog.textContent).toContain("It disappears from your history. The report on the laptop is kept.");
    expect(doc.activeElement.textContent).toBe("Cancel");

    $(".modal .btn").click();
    await settle();
    expect($(".modal")).toBeNull();
    expect(server.only("PATCH")).toHaveLength(0);
    expect($$(".row")).toHaveLength(2);
    expect(doc.activeElement).toBe($('[data-menu-btn="s1"]'));

    openMenu("s1");
    $(".menu-item.is-danger").click();
    $(".modal .btn-danger").click();
    await settle();
    const patch = server.only("PATCH", "sessions")[0]!;
    expect(patch.query).toEqual({ id: "eq.s1" });
    expect(Object.keys(patch.body)).toEqual(["deleted_at"]);
    expect(Number.isNaN(Date.parse(patch.body.deleted_at))).toBe(false);
    expect($$(".row-title").map((n) => n.textContent)).toEqual(["Second"]);
    expect(server.only("DELETE")).toHaveLength(0);
    await advance(10_000);
    expect($$(".row-title").map((n) => n.textContent)).toEqual(["Second"]);
  });

  it("goes Home when the open session is deleted", async () => {
    fakeNow();
    await boot({ seed: seed() });
    $('.row[data-id="s1"] .row-main').click();
    await settle();
    expect($(".title-btn")).not.toBeNull();
    openMenu("s1");
    $(".menu-item.is-danger").click();
    $(".modal .btn-danger").click();
    await settle();
    expect($(".greeting")).not.toBeNull();
    expect($(".title-btn")).toBeNull();
  });

  it("restores the session (and the open view) when the delete fails", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    $('.row[data-id="s1"] .row-main').click();
    await settle();
    server.fail = (r) => (r.method === "PATCH" ? 500 : null);
    openMenu("s1");
    $(".menu-item.is-danger").click();
    $(".modal .btn-danger").click();
    await settle();
    expect($$(".row")).toHaveLength(2);
    expect(text(".title-btn")).toBe("First");
    expect(text("#toasts")).toContain("Couldn't delete");
  });

  it("Escape and a click outside the dialog cancel it", async () => {
    fakeNow();
    await boot({ seed: seed() });
    for (const cancel of [() => press($(".modal"), "Escape"), () => $(".backdrop").click()]) {
      openMenu("s2");
      $(".menu-item.is-danger").click();
      expect($(".modal")).not.toBeNull();
      cancel();
      expect($(".modal")).toBeNull();
    }
    expect($$(".row")).toHaveLength(2);
  });
});

describe("dialog", () => {
  it("traps focus inside and returns it afterwards", async () => {
    fakeNow();
    doc.body.innerHTML = '<button id="opener">Open</button><main id="main"></main>';
    const opener = $("#opener");
    opener.focus();
    const answer = confirmDialog({ title: "Sure?", body: "Really.", confirmLabel: "Yes", danger: true });
    const [cancel, ok] = $$(".modal .btn");
    expect(doc.activeElement).toBe(cancel);
    press(cancel, "Tab", { shiftKey: true });
    expect(doc.activeElement).toBe(ok);
    press(ok, "Tab");
    expect(doc.activeElement).toBe(cancel);
    press(cancel, "Tab");
    press(cancel, "a");
    opener.focus();
    press($(".backdrop"), "Tab");
    expect(doc.activeElement).toBe(cancel);
    ok.click();
    expect(await answer).toBe(true);
    expect($(".modal")).toBeNull();
    expect(doc.activeElement).toBe(opener);
  });

  it("falls back to the main area when the opener is gone", async () => {
    fakeNow();
    doc.body.innerHTML = '<button id="opener">Open</button><main id="main" tabindex="-1"></main>';
    $("#opener").focus();
    const answer = confirmDialog({ title: "T", body: "B", confirmLabel: "Go" });
    $("#opener").remove();
    press($(".backdrop"), "Escape");
    expect(await answer).toBe(false);
    expect(doc.activeElement).toBe($("#main"));
  });
});

describe("home", () => {
  it("greets by the hour, shows the composer, chips and an idle Tonight card", async () => {
    fakeNow();
    await boot();
    expect(text(".greeting")).toBe("Good evening");
    expect(text(".lede")).toBe("What should the crew work on?");
    expect($(".composer-input").getAttribute("placeholder")).toBe("Describe a task for the crew…");
    expect($(".send").disabled).toBe(true);
    expect($$(".chip-btn")).toHaveLength(4);
    expect(text(".tonight-card")).toBe("Nothing is running. Send a prompt, or start a night on your laptop.");
    expect(text(".top-plain")).toBe("New session");
  });

  it("greets in the morning", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 8, 0));
    await boot();
    expect(text(".greeting")).toBe("Good morning");
  });

  it("fills the composer from a suggestion", async () => {
    fakeNow();
    await boot();
    $$(".chip-btn")[0].click();
    expect($(".composer-input").value).toBe("Add tests for the budget package");
    expect($(".send").disabled).toBe(false);
    expect(doc.activeElement).toBe($(".composer-input"));
  });

  it("shows the running night with progress and opens it on click", async () => {
    fakeNow();
    await boot({ seed: { sessions: [session("run", { status: "running", title: "Night run", tasks_done: 3 })] } });
    const card = $(".tonight-card");
    expect(card.tagName).toBe("BUTTON");
    expect(card.textContent).toContain("Night run");
    expect(card.textContent).toContain("3 tasks done");
    expect(card.textContent).toContain("1.2M of 6M tokens");
    card.click();
    await settle();
    expect(text(".title-btn")).toBe("Night run");
  });

  it("enables Send only with text, counts near the limit and refuses too much", async () => {
    fakeNow();
    const { server } = await boot();
    const input = $(".composer-input");
    type(input, "hello");
    expect($(".send").disabled).toBe(false);
    expect(text(".counter")).toBe("");
    type(input, "x".repeat(1850));
    expect(text(".counter")).toBe("1850 / 2000");
    type(input, "x".repeat(2001));
    expect($(".counter").classList.contains("is-over")).toBe(true);
    press(input, "Enter");
    await settle();
    expect(server.only("POST")).toHaveLength(0);
    expect(text("#toasts")).toContain("at most 2000");
    expect(input.value).toHaveLength(2001);
    type(input, "   ");
    expect($(".send").disabled).toBe(true);
    press(input, "Enter");
    expect(server.only("POST")).toHaveLength(0);
  });

  it("Shift+Enter makes a new line and sends nothing", async () => {
    fakeNow();
    const { server } = await boot();
    type($(".composer-input"), "line one");
    const event = press($(".composer-input"), "Enter", { shiftKey: true });
    expect(event.defaultPrevented).toBe(false);
    await settle();
    expect(server.only("POST")).toHaveLength(0);
  });

  it("Enter inserts a prompt command and shows the draft conversation", async () => {
    fakeNow();
    const { server } = await boot();
    type($(".composer-input"), "  Add tests for the budget package  ");
    press($(".composer-input"), "Enter");
    await settle();
    const post = server.only("POST", "commands")[0]!;
    expect(post.body).toEqual({ type: "prompt", payload: { text: "Add tests for the budget package" } });
    expect(text(".draft-text")).toBe("Add tests for the budget package");
    expect(text(".sys-line")).toBe("Sent to your laptop");
    expect($(".typing")).not.toBeNull();
    expect(text(".top-plain")).toBe("New session");
  });

  it("the send button sends too, and only once while the request is in flight", async () => {
    fakeNow();
    const { server } = await boot();
    type($(".composer-input"), "Do the thing");
    $(".send").click();
    $(".send").click();
    await settle();
    expect(server.only("POST", "commands")).toHaveLength(1);
  });

  it("keeps the typed text and explains when sending fails", async () => {
    fakeNow();
    const { server } = await boot();
    server.fail = (r) => (r.method === "POST" ? "network" : null);
    type($(".composer-input"), "Please keep me");
    press($(".composer-input"), "Enter");
    await settle();
    expect($(".composer-input").value).toBe("Please keep me");
    expect(text("#toasts")).toContain("Couldn't send");
    expect(text("#toasts")).toContain("Your text is still here");
    expect($(".greeting")).not.toBeNull();
    expect($(".send").disabled).toBe(false);
  });

  it("turns the draft into the real session once the laptop creates it", async () => {
    fakeNow();
    const { server } = await boot({ seed: { sessions: [session("old", { started_at: iso(2) })] } });
    type($(".composer-input"), "Write docs");
    press($(".composer-input"), "Enter");
    await settle();
    expect($(".draft-text")).not.toBeNull();
    await advance(5000);
    expect($(".draft-text")).not.toBeNull();
    server.db.sessions!.push(session("fresh", { title: "Write docs", kind: "prompt", status: "running", started_at: new Date().toISOString() }));
    await advance(5000);
    expect($(".draft-text")).toBeNull();
    expect(text(".title-btn")).toBe("Write docs");
    expect($(".bubble").textContent).toBe("Write docs");
    expect(rowOf("fresh").classList.contains("is-active")).toBe(true);
  });

  it("after 60 seconds asks whether the laptop is serving, with Retry and Cancel", async () => {
    fakeNow();
    await boot();
    type($(".composer-input"), "Anyone there?");
    press($(".composer-input"), "Enter");
    await settle();
    await advance(59_000);
    expect($(".waiting")).toBeNull();
    await advance(2000);
    const waiting = $(".waiting");
    expect(waiting.textContent).toContain("Waiting for your laptop. Is moonlighter serve running?");
    expect(waiting.querySelector("code").textContent).toBe("moonlighter serve");
    const [retry, cancel] = [...waiting.querySelectorAll("button")];
    retry.click();
    expect($(".waiting")).toBeNull();
    expect(text(".sys-line")).toBe("Sent to your laptop");
    await advance(61_000);
    expect($(".waiting")).not.toBeNull();
    $$(".waiting button")[1].click();
    expect($(".greeting")).not.toBeNull();
    expect(cancel).toBeDefined();
  });
});

describe("session view", () => {
  const events = [
    { id: 1, session_id: "run", ts: iso(0, 20), kind: "system", task_id: null, text: "Night started with 2 tasks" },
    { id: 2, session_id: "run", ts: iso(0, 20), kind: "step", task_id: "t1", text: 'Task "Add tests" step 1 of 7: plan' },
    { id: 3, session_id: "run", ts: iso(0, 20), kind: "step", task_id: "t1", text: 'Task "Add tests" step 2 of 7: worktree' },
    { id: 4, session_id: "run", ts: iso(0, 20), kind: "outcome", task_id: "t2", text: 'Task "Fix lint" finished: needs you (unclear spec)' },
    { id: 5, session_id: "run", ts: iso(0, 20), kind: "budget", task_id: null, text: "Top-up of 500,000 tokens approved" },
    { id: 6, session_id: "other", ts: iso(0, 20), kind: "note", task_id: null, text: "elsewhere" },
  ];
  const seed = () => ({
    sessions: [
      session("run", { status: "running", title: "Night 2026-12-18", started_at: iso(0, 20), tokens_used: 500_000 }),
      session("pr", { kind: "prompt", status: "done", title: "Add tests for budget", started_at: iso(0, 9) }),
    ],
    events: events.map((e) => ({ ...e })),
  });
  const open = async (id: string) => {
    $(`.row[data-id="${id}"] .row-main`).click();
    await settle();
  };

  it("reads like a conversation: the night card, tasks with step chips and outcome pills", async () => {
    fakeNow();
    await boot({ seed: seed() });
    await open("run");
    expect(text(".title-btn")).toBe("Night 2026-12-18");
    expect(text(".top-meta .badge")).toBe("Running");
    expect(text(".tokens")).toBe("500K of 6M tokens");
    expect(text(".sys-card")).toContain("Overnight run, started");
    expect($$(".task-title").map((n) => n.textContent)).toEqual(["Add tests", "Fix lint"]);
    const first = $$(".msg")[0];
    expect([...first.querySelectorAll(".step")].map((n: any) => [n.textContent, n.className.replace("step ", "")])).toEqual([
      ["plan", "step-done"],
      ["worktree", "step-current"],
      ["tirion", "step-todo"],
      ["verify", "step-todo"],
      ["commit", "step-todo"],
      ["gate", "step-todo"],
      ["record", "step-todo"],
    ]);
    expect($(".pill").textContent).toBe("Needs you");
    expect($(".pill").className).toContain("pill-needs_you");
    expect(text(".reason")).toBe("unclear spec");
    expect(text(".convo")).toContain("Night started with 2 tasks");
    expect(text(".convo")).toContain("Top-up of 500,000 tokens approved");
    expect(text(".convo")).not.toContain("elsewhere");
    expect($(".typing").textContent).toContain("Crew is working…");
    expect($$(".stamp").length).toBeGreaterThan(0);
    expect($(".stamp").getAttribute("datetime")).toBeTruthy();
    expect($(".composer-input").getAttribute("placeholder")).toBe("Queue a new session for your laptop…");
  });

  it("opens a prompt session with the prompt as a right-aligned bubble and no typing indicator", async () => {
    fakeNow();
    await boot({ seed: seed() });
    await open("pr");
    expect(text(".bubble")).toBe("Add tests for budget");
    expect($(".bubble-row")).not.toBeNull();
    expect(text(".top-meta .badge")).toBe("Done");
    expect($(".typing")).toBeNull();
    expect($(".sys-card")).toBeNull();
  });

  it("queues the next prompt from the session composer", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    await open("pr");
    type($(".composer-input"), "Next thing");
    press($(".composer-input"), "Enter");
    await settle();
    expect(server.only("POST", "commands")[0]!.body).toEqual({ type: "prompt", payload: { text: "Next thing" } });
    expect($(".draft-text")).not.toBeNull();
  });

  it("polls events with id > lastSeenId and never duplicates them", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    await open("run");
    const loads = () => server.only("GET", "events").filter((r) => r.query.session_id);
    expect(loads()[0]!.query).toMatchObject({ session_id: "eq.run", id: "gt.0", order: "id.asc" });
    expect(loads()).toHaveLength(1);
    const count = () => $$(".msg").length;
    const initial = count();

    await advance(3000);
    expect(loads()).toHaveLength(2);
    expect(loads()[1]!.query.id).toBe("gt.5");
    expect(count()).toBe(initial);

    server.db.events!.push({ id: 7, session_id: "run", ts: iso(0, 21), kind: "step", task_id: "t1", text: 'Task "Add tests" step 3 of 7: tirion' });
    await advance(3000);
    expect(loads()[2]!.query.id).toBe("gt.5");
    expect($$(".msg")[0].querySelectorAll(".step-current")[0].textContent).toBe("tirion");
    expect(count()).toBe(initial);
    await advance(3000);
    expect(loads()[3]!.query.id).toBe("gt.7");
    expect(count()).toBe(initial);
  });

  it("polls every 3 seconds while running and every 15 seconds otherwise; sessions every 5 seconds", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    await open("pr");
    const loads = () => server.only("GET", "events").filter((r) => r.query.session_id).length;
    const base = loads();
    await advance(14_000);
    expect(loads()).toBe(base);
    await advance(1500);
    expect(loads()).toBe(base + 1);

    const sessionsBefore = server.only("GET", "sessions").length;
    await advance(10_000);
    expect(server.only("GET", "sessions").length).toBe(sessionsBefore + 2);
  });

  it("follows a status change from the laptop", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    await open("run");
    expect($(".typing")).not.toBeNull();
    Object.assign(server.db.sessions!.find((s) => s.id === "run"), { status: "done", tokens_used: 2_000_000 });
    await advance(5000);
    expect(text(".top-meta .badge")).toBe("Done");
    expect($(".typing")).toBeNull();
    expect(text(".tokens")).toBe("2M of 6M tokens");
  });

  it("scrolls to new events only when at the bottom, otherwise offers Jump to latest", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    await open("run");
    const scroller = $(".session-view .scroller");
    let top = 0;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (v: number) => void (top = v) });
    const push = (id: number) =>
      server.db.events!.push({ id, session_id: "run", ts: iso(0, 21), kind: "note", task_id: null, text: `More ${id}` });

    top = 600;
    push(10);
    await advance(3000);
    expect(top).toBe(1000);
    expect($(".jump").hidden).toBe(true);

    top = 100;
    push(11);
    await advance(3000);
    expect(top).toBe(100);
    expect($(".jump").hidden).toBe(false);
    expect($(".jump").textContent).toBe("Jump to latest");

    $(".jump").click();
    expect(top).toBe(1000);
    expect($(".jump").hidden).toBe(true);

    top = 50;
    scroller.dispatchEvent(new win.Event("scroll"));
    expect($(".jump").hidden).toBe(false);
    top = 590;
    scroller.dispatchEvent(new win.Event("scroll"));
    expect($(".jump").hidden).toBe(true);
  });
});

describe("budget", () => {
  const seed = () => ({
    sessions: [session("run", { status: "running", title: "Night run", tokens_used: 1_200_000, budget_tokens: 6_000_000 })],
    commands: [
      { id: "c1", type: "topup", payload: { tokens: 500_000 }, status: "rejected", note: "topup needs a whole number", created_at: "2026-12-18T10:00:00Z" },
      { id: "c0", type: "prompt", payload: { text: "x" }, status: "done", note: null, created_at: "2026-12-18T09:00:00Z" },
      { id: "c2", type: "stop", payload: {}, status: "pending", note: null, created_at: "2026-12-18T08:00:00Z" },
    ],
  });
  const openBudget = async () => {
    $('[data-nav="budget"]').click();
    await settle();
  };

  it("shows the ring, the numbers, what is left and the laptop's answers", async () => {
    fakeNow();
    await boot({ seed: seed() });
    await openBudget();
    expect(text(".top-plain")).toBe("Budget");
    expect(text(".ring-value")).toBe("1.2M");
    expect(text(".ring-sub")).toBe("of 6M");
    expect(text(".remaining")).toBe("4.8M left");
    expect($(".ring").style.getPropertyValue("--pct")).toBe("20");
    expect($$(".preset").map((n) => n.textContent)).toEqual(["250K", "500K", "1M"]);
    const commands = $$(".command").map((n) => n.textContent);
    expect(commands[0]).toContain("Top-up of 500K tokens");
    expect(commands[0]).toContain("Rejected");
    expect(commands[0]).toContain("topup needs a whole number");
    expect(commands[1]).toContain("New prompt");
    expect(commands[1]).toContain("Done");
    expect(commands[2]).toContain("Stop the night");
    expect(commands[2]).toContain("Pending");
  });

  it("copes with nothing to show", async () => {
    fakeNow();
    await boot();
    await openBudget();
    expect(text(".remaining")).toBe("No budget set");
    expect(text(".ring-sub")).toBe("no budget");
    expect(text(".commands")).toBe("Nothing sent yet.");
  });

  it("validates a top-up from 1 to 10,000,000 before sending anything", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    await openBudget();
    for (const bad of ["0", "10000001", "abc", "", "1.5"]) {
      $("#topup-amount").value = bad;
      $(".topup-row .btn-primary").click();
      await settle();
      expect(text(".form-error"), bad).not.toBe("");
    }
    expect(server.only("POST", "commands")).toHaveLength(0);
  });

  it("sends a preset or a custom top-up as a commands row", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    await openBudget();
    $$(".preset")[1].click();
    expect($("#topup-amount").value).toBe("500000");
    $(".topup-row .btn-primary").click();
    await settle();
    expect(server.only("POST", "commands")[0]!.body).toEqual({ type: "topup", payload: { tokens: 500_000 } });
    expect($("#topup-amount").value).toBe("");
    expect(text(".form-error")).toBe("");
    expect(text("#toasts")).toContain("Top-up sent");

    $("#topup-amount").value = "1,234";
    $(".topup-row .btn-primary").click();
    await settle();
    expect(server.only("POST", "commands")[1]!.body).toEqual({ type: "topup", payload: { tokens: 1234 } });
    expect($$(".command")[0].textContent).toContain("Top-up of 1.2K tokens");
  });

  it("keeps the amount and says why when a top-up cannot be sent", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    await openBudget();
    server.fail = (r) => (r.method === "POST" ? "network" : null);
    $("#topup-amount").value = "250000";
    $(".topup-row .btn-primary").click();
    await settle();
    expect($("#topup-amount").value).toBe("250000");
    expect(text(".form-error")).toBe("Can't reach the server");
  });

  it("stopping the night needs a confirmation", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    await openBudget();
    const stop = $(".danger-zone .btn-danger");
    stop.click();
    expect($(".modal").textContent).toContain("Stop the night?");
    $(".modal .btn").click();
    await settle();
    expect(server.only("POST", "commands")).toHaveLength(0);
    expect(doc.activeElement).toBe(stop);

    stop.click();
    $(".modal .btn-danger").click();
    await settle();
    expect(server.only("POST", "commands")[0]!.body).toEqual({ type: "stop" });
    expect(text("#toasts")).toContain("Stop sent");
  });

  it("reports a failed stop", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed() });
    await openBudget();
    server.fail = (r) => (r.method === "POST" ? 500 : null);
    $(".danger-zone .btn-danger").click();
    $(".modal .btn-danger").click();
    await settle();
    expect(text("#toasts")).toContain("Something went wrong (HTTP 500)");
  });
});

describe("connection indicator", () => {
  it("is Live after a good poll, Reconnecting with backoff, Offline without a network, then Live again", async () => {
    fakeNow();
    const { server } = await boot();
    expect($(".conn").getAttribute("data-status")).toBe("live");
    expect(text(".conn-label")).toBe("Live");
    expect($(".conn").getAttribute("aria-live")).toBe("polite");

    server.fail = () => "network";
    await advance(5000);
    expect($(".conn").getAttribute("data-status")).toBe("reconnecting");
    expect(text(".conn-label")).toBe("Reconnecting");
    const failed = server.only("GET", "sessions").length;
    await advance(9000);
    expect(server.only("GET", "sessions").length).toBe(failed);
    await advance(1500);
    expect(server.only("GET", "sessions").length).toBe(failed + 1);

    win.dispatchEvent(new win.Event("offline"));
    expect($(".conn").getAttribute("data-status")).toBe("offline");
    expect(text(".conn-label")).toBe("Offline");

    server.fail = null;
    win.dispatchEvent(new win.Event("online"));
    await settle();
    expect($(".conn").getAttribute("data-status")).toBe("live");
  });

  it("goes stale to Reconnecting when nothing succeeds for 15 seconds", async () => {
    fakeNow();
    const { server } = await boot();
    server.fail = () => 500;
    await advance(20_000);
    expect($(".conn").getAttribute("data-status")).toBe("reconnecting");
  });

  it("maps errors to plain messages", () => {
    expect(errorMessage({ status: 0 })).toBe("Can't reach the server");
    expect(errorMessage({ status: 401 })).toBe("Your session ended. Sign in again");
    expect(errorMessage({ status: 500 })).toBe("Something went wrong (HTTP 500)");
    expect(errorMessage(new Error("x"))).toBe("Something went wrong");
  });
});

describe("untrusted text", () => {
  it("renders titles, events, notes and command notes from the database as plain text", async () => {
    fakeNow();
    await boot({
      seed: {
        sessions: [session("run", { status: "running", title: EVIL, tokens_used: 10, budget_tokens: 100 })],
        events: [
          { id: 1, session_id: "run", ts: iso(0, 20), kind: "note", task_id: null, text: EVIL },
          { id: 2, session_id: "run", ts: iso(0, 20), kind: "step", task_id: "t", text: `Task "${EVIL}" step 1 of 7: plan` },
          { id: 3, session_id: "run", ts: iso(0, 20), kind: "outcome", task_id: "t", text: `Task "${EVIL}" finished: needs you (${EVIL})` },
        ],
        commands: [{ id: "c", type: "topup", payload: { tokens: 1 }, status: "rejected", note: EVIL, created_at: iso(0, 10) }],
      },
    });
    const noImages = () => {
      expect($$("img")).toHaveLength(0);
      expect(doc.body.querySelector("[onerror]")).toBeNull();
    };
    expect(text(".row-title")).toBe(EVIL);
    expect(text('[data-nav="tonight"]')).toContain(EVIL);
    expect(text(".tonight-card")).toContain(EVIL);
    noImages();

    $(".tonight-card").click();
    await settle();
    expect(text(".title-btn")).toBe(EVIL);
    expect(text(".convo")).toContain(EVIL);
    expect($$(".task-title").map((n) => n.textContent)).toEqual([EVIL]);
    noImages();

    $('[data-nav="budget"]').click();
    await settle();
    expect(text(".command-note")).toBe(EVIL);
    expect(text(".budget-copy")).toContain(EVIL);
    noImages();

    $("button[aria-controls=sidebar]").click();
    $(`[data-menu-btn="run"]`).click();
    expect($(`[data-menu-btn="run"]`).getAttribute("aria-label")).toBe(`Options for ${EVIL}`);
    noImages();
  });
});

describe("needs you", () => {
  const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000).toISOString();
  const ask = (id = 10, extra: Record<string, unknown> = {}) => ({
    id,
    session_id: "run",
    ts: iso(0, 20),
    kind: "escalation",
    task_id: null,
    text: JSON.stringify({ type: "topup", needed: 600_000, tasks: 3, recommended: 750_000, options: [250_000, 500_000, 1_000_000], deadline: minutes(24), ...extra }),
  });
  const answered = (id: number, result = "granted") => ({
    id,
    session_id: "run",
    ts: iso(0, 21),
    kind: "escalation-done",
    task_id: null,
    text: JSON.stringify({ type: "topup", result, tokens: 500_000 }),
  });
  const stuck = (id: number, title: string, reason: string) => ({
    id,
    session_id: "run",
    ts: iso(0, 20),
    kind: "outcome",
    task_id: `t${id}`,
    text: `Task "${title}" finished: needs you (${reason})`,
  });
  const seed = (events: any[]) => ({ sessions: [session("run", { status: "running", title: "Night run" })], events });
  const openTab = async () => {
    $('[data-nav="needs"]').click();
    await settle();
  };
  const presetLabels = () => $$(".needs-card .preset").map((b) => b.textContent);

  it("shows the open top-up first, with its text, countdown and options, and a badge everywhere", async () => {
    fakeNow();
    await boot({ seed: seed([stuck(11, "Fix lint", "unclear spec"), ask()]) });
    expect(text('[data-nav="needs"] .count-badge')).toBe("2");
    expect(text('[data-nav="needs"]')).toContain("Needs you");
    expect(doc.title).toBe("(2) Moonlighter");
    const toggle = $("button[aria-controls=sidebar]");
    expect(toggle.querySelector(".toggle-badge").textContent).toBe("2");
    expect(toggle.getAttribute("aria-label")).toBe("Toggle sidebar, 2 waiting for you");
    const nav = $$(".nav-item").map((n) => n.getAttribute("data-nav"));
    expect(nav).toEqual(["tonight", "needs", "budget"]);

    expect(text(".banner")).toContain("The crew needs a top-up decision");
    $(".banner button").click();
    await settle();
    expect(text(".top-plain")).toBe("Needs you");
    const card = $(".needs-card");
    expect($(".needs-list").firstElementChild).toBe(card);
    expect(card.classList.contains("is-open")).toBe(true);
    expect(card.tagName).toBe("SECTION");
    expect(doc.getElementById(card.getAttribute("aria-labelledby")).textContent).toBe("The crew ran out of budget");
    expect(text(".needs-text")).toBe("3 tasks are waiting. About 600K more tokens would finish them.");
    expect(text(".countdown")).toBe("Answer within 24 min");
    expect($(".countdown").getAttribute("aria-live")).toBe("off");
    expect($(".needs-list").getAttribute("aria-live")).toBe("polite");
    expect(presetLabels()).toEqual(["250K", "500K", "750KRecommended", "1M"]);
    expect($(".preset.is-recommended").getAttribute("aria-label")).toBe("Add 750K tokens, recommended");
    expect($$(".needs-task")).toHaveLength(1);
    expect(text(".needs-task")).toContain("Fix lint");
    expect(text(".needs-task .reason")).toBe("unclear spec");
  });

  it("says one task is waiting and does not repeat a recommended amount that is already an option", async () => {
    fakeNow();
    await boot({ seed: seed([ask(10, { tasks: 1, recommended: 500_000 })]) });
    await openTab();
    expect(text(".needs-text")).toContain("1 task is waiting.");
    expect(presetLabels()).toEqual(["250K", "500KRecommended", "1M"]);
  });

  it("shows the empty state with the moon when nothing needs you", async () => {
    fakeNow();
    await boot({ seed: seed([]) });
    expect(doc.title).toBe("Moonlighter");
    expect($(".banner")).toBeNull();
    expect($('[data-nav="needs"] .count-badge')).toBeNull();
    expect(text('[data-nav="needs"]')).toContain("Nothing waiting");
    expect($(".toggle-badge").hidden).toBe(true);
    await openTab();
    expect(text(".needs-empty")).toBe("Nothing needs you right now. The crew is on its own tonight.");
    expect($(".needs-empty .moon-mark")).not.toBeNull();
  });

  it("ignores bad JSON, answered requests and requests with no deadline", async () => {
    fakeNow();
    await boot({
      seed: seed([{ ...ask(10), text: "{{ not json" }, ask(12), answered(13), ask(14, { deadline: undefined })]),
    });
    expect($('[data-nav="needs"] .count-badge')).toBeNull();
    expect($(".banner")).toBeNull();
    await openTab();
    expect($(".needs-card")).toBeNull();
    expect($(".needs-empty")).not.toBeNull();
  });

  it("fetches the newest rows of each kind every 5 seconds", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed([]) });
    const needs = () => server.only("GET", "events").filter((r) => !r.query.session_id);
    const first = needs();
    expect(first.map((r) => [r.query.kind, r.query.limit, r.query.order])).toEqual([
      ["eq.escalation", "5", "id.desc"],
      ["eq.escalation-done", "10", "id.desc"],
      ["eq.outcome", "20", "id.desc"],
    ]);
    expect(first[2]!.query.text).toBe("like.*needs you*");
    await advance(5000);
    expect(needs()).toHaveLength(6);
  });

  it("counts down every second, then says nobody answered and drops the buttons", async () => {
    fakeNow();
    await boot({ seed: seed([ask()]) });
    await openTab();
    await advance(61_000);
    expect(text(".countdown")).toBe("Answer within 23 min");
    await advance(22 * 60_000);
    expect(text(".countdown")).toBe("Answer within 59 s");
    expect($$(".needs-card .preset").length).toBeGreaterThan(0);
    await advance(60_000);
    expect(text(".countdown")).toBe("No answer in time, the crew will wrap up");
    expect($(".needs-card").classList.contains("is-open")).toBe(false);
    expect($$(".needs-card .preset")).toHaveLength(0);
    expect($('[data-nav="needs"] .count-badge')).toBeNull();
    expect(doc.title).toBe("Moonlighter");
    await advance(11 * 60_000);
    expect($(".needs-card")).toBeNull();
    expect($(".needs-empty")).not.toBeNull();
  });

  it("sends the chosen amount as a command and follows it until the laptop answers", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed([ask()]) });
    await openTab();
    $$(".needs-card .preset")[1].click();
    await settle();
    expect(server.only("POST", "commands")[0]!.body).toEqual({ type: "topup", payload: { tokens: 500_000 } });
    expect(text(".needs-card .command")).toContain("Sent to your laptop");
    expect(text(".needs-card .command .badge")).toBe("Pending");
    expect($$(".needs-card .preset")).toHaveLength(0);

    server.db.commands![0]!.status = "taken";
    await advance(5000);
    expect(text(".needs-card .command .badge")).toBe("Taken");
    server.db.commands![0]!.status = "done";
    await advance(5000);
    expect(text(".needs-card .command .badge")).toBe("Done");

    server.db.events!.push(answered(20));
    await advance(5000);
    expect($(".needs-card")).toBeNull();
    expect($(".needs-empty")).not.toBeNull();
  });

  it("shows the reason a laptop refused and lets you choose again", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed([ask()]) });
    await openTab();
    $$(".needs-card .preset")[0].click();
    await settle();
    server.db.commands![0]!.status = "rejected";
    server.db.commands![0]!.note = "topup needs a whole number";
    await advance(5000);
    expect(text(".needs-card .command-note")).toBe("Your laptop said no: topup needs a whole number");
    expect($$(".needs-card .preset").length).toBe(4);
    $$(".needs-card .preset")[2].click();
    await settle();
    expect(server.only("POST", "commands")).toHaveLength(2);
    expect(text(".needs-card .command")).toContain("Sent to your laptop");
  });

  it("validates a custom amount from 1 to 10,000,000 before sending", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed([ask()]) });
    await openTab();
    const field = () => $(".needs-card .topup-row .field");
    for (const bad of ["", "abc", "0", "10,000,001", "1.5"]) {
      field().value = bad;
      $(".needs-card .topup-row .btn-primary").click();
      await settle();
      expect(text(".needs-card .form-error")).not.toBe("");
    }
    expect(server.only("POST")).toHaveLength(0);
    field().value = "123,456";
    $(".needs-card .topup-row .btn-primary").click();
    await settle();
    expect(server.only("POST", "commands")[0]!.body).toEqual({ type: "topup", payload: { tokens: 123_456 } });
  });

  it("explains a failed send and keeps the buttons", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed([ask(), stuck(11, "Fix lint", "why")]) });
    await openTab();
    server.fail = (request) => (request.method === "POST" ? 500 : null);
    $$(".needs-card .preset")[0].click();
    await settle();
    expect(text("#toasts")).toContain("Couldn't send: Something went wrong (HTTP 500)");
    expect(text(".needs-card .form-error")).toBe("Something went wrong (HTTP 500)");
    expect($$(".needs-card .preset").length).toBe(4);
    const retry = $(".needs-task .btn");
    retry.click();
    await settle();
    expect(retry.disabled).toBe(false);
    expect($(".needs-task .badge")).toBeNull();
  });

  it("'Not now' hides the request on this device and sends nothing", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed([ask()]) });
    await openTab();
    const button = $$(".needs-card .btn").find((b) => b.textContent === "Not now");
    button.click();
    await settle();
    expect($(".needs-card")).toBeNull();
    expect(server.only("POST")).toHaveLength(0);
    expect(server.only("PATCH")).toHaveLength(0);
    expect($('[data-nav="needs"] .count-badge')).toBeNull();
    expect(doc.title).toBe("Moonlighter");
    expect(JSON.parse(storage.getItem("moonlighter.notNow")!)).toEqual([10]);
    await advance(5000);
    expect($(".needs-card")).toBeNull();

    apps.pop().destroy();
    await boot({ keep: true, server });
    await openTab();
    expect($(".needs-card")).toBeNull();
    expect($(".needs-empty")).not.toBeNull();
  });

  it("queues a retry as a prompt command, once", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed([stuck(11, "Fix lint", "unclear spec")]) });
    await openTab();
    const retry = $(".needs-task .btn");
    expect(retry.textContent).toBe("Retry as a new session");
    expect(retry.getAttribute("aria-label")).toBe("Retry as a new session: Fix lint");
    retry.click();
    await settle();
    expect(server.only("POST", "commands")).toHaveLength(1);
    expect(server.only("POST", "commands")[0]!.body).toEqual({ type: "prompt", payload: { text: "Retry: Fix lint" } });
    expect(text(".needs-task .badge")).toBe("Queued");
    expect($$(".needs-task .btn").map((b) => b.textContent)).toEqual(["Dismiss"]);
    expect($('[data-nav="needs"] .count-badge')).not.toBeNull();
  });

  it("dismisses a task for good, by event id", async () => {
    fakeNow();
    const { server } = await boot({ seed: seed([stuck(11, "Fix lint", "a"), stuck(12, "Fix docs", "b")]) });
    await openTab();
    expect($$(".needs-task .task-title").map((n) => n.textContent)).toEqual(["Fix docs", "Fix lint"]);
    const dismiss = $$(".needs-task")[0].querySelector(".btn-quiet");
    expect(dismiss.getAttribute("aria-label")).toBe("Dismiss: Fix docs");
    dismiss.click();
    await settle();
    expect($$(".needs-task .task-title").map((n) => n.textContent)).toEqual(["Fix lint"]);
    expect(text('[data-nav="needs"] .count-badge')).toBe("1");
    expect(JSON.parse(storage.getItem("moonlighter.dismissed")!)).toEqual([12]);
    expect(server.only("POST")).toHaveLength(0);

    apps.pop().destroy();
    await boot({ keep: true, server });
    await openTab();
    expect($$(".needs-task .task-title").map((n) => n.textContent)).toEqual(["Fix lint"]);
    $(".needs-task .btn-quiet").click();
    await settle();
    expect($(".needs-empty")).not.toBeNull();
  });

  it("copes with unreadable remembered lists", async () => {
    fakeNow();
    storage.setItem("moonlighter.notNow", "{{");
    storage.setItem("moonlighter.dismissed", '"text"');
    await boot({ keep: true, seed: seed([ask()]) });
    expect(text('[data-nav="needs"] .count-badge')).toBe("1");
  });

  it("shows a long reason cut to 160 characters", async () => {
    fakeNow();
    await boot({ seed: seed([stuck(11, "Fix lint", "y".repeat(400))]) });
    await openTab();
    expect(text(".needs-task .reason")).toHaveLength(160);
  });

  it("keeps task titles and reasons from the database as plain text", async () => {
    fakeNow();
    await boot({ seed: seed([stuck(11, EVIL, EVIL)]) });
    await openTab();
    expect(text(".needs-task .task-title")).toBe(EVIL);
    expect(text(".needs-task .reason")).toBe(EVIL);
    expect($(".needs-task .btn").getAttribute("aria-label")).toBe(`Retry as a new session: ${EVIL}`);
    expect($$("img")).toHaveLength(0);
    expect(doc.body.querySelector("[onerror]")).toBeNull();
  });

  it("writes escalation rows in a session as readable lines, never raw JSON, and leaves other kinds as text", async () => {
    fakeNow();
    await boot({ seed: seed([ask(1), answered(2), { ...ask(3), kind: "escalation-done", text: "junk" }, { id: 4, session_id: "run", ts: iso(0, 21), kind: "mystery", task_id: null, text: "plain words" }]) });
    $('.row[data-id="run"] .row-main').click();
    await settle();
    const lines = $$(".convo .sys-line").map((n) => n.firstChild.textContent);
    expect(lines).toEqual(["Asked you for a top-up of about 600K tokens", "Top-up approved: 500K tokens", "A decision was settled"]);
    expect(text(".convo")).not.toContain("{");
    expect(text(".convo .note-mystery")).toBe("plain words");
  });

  it("goes back to the plain title after signing out", async () => {
    fakeNow();
    await boot({ seed: seed([ask()]) });
    expect(doc.title).toBe("(1) Moonlighter");
    $(".sidebar-foot .btn-quiet").click();
    await settle();
    expect(doc.title).toBe("Moonlighter");
    expect($(".needs-card")).toBeNull();
  });
});

describe("service worker registration", () => {
  it("registers sw.js when the browser supports it and does nothing otherwise", async () => {
    const register = vi.fn(async () => ({}));
    registerServiceWorker({ navigator: { serviceWorker: { register } } });
    expect(register).toHaveBeenCalledWith("sw.js");
    registerServiceWorker({ navigator: {} });
    const failing = vi.fn(async () => {
      throw new Error("no");
    });
    registerServiceWorker({ navigator: { serviceWorker: { register: failing } } });
    await Promise.resolve();
    expect(failing).toHaveBeenCalled();
  });
});

describe("ask mode", () => {
  function askFetch(reply: (init: any) => { status: number; body: unknown }) {
    const server = fakeServer({ sessions: [session("s1")] });
    const calls: { url: string; init: any }[] = [];
    const fetch = async (url: string, init: any) => {
      if (!url.startsWith("/api/")) return server.fetch(url, init);
      calls.push({ url, init });
      const { status, body } = reply(init);
      return { status, text: async () => JSON.stringify(body) };
    };
    return { server, calls, fetch };
  }

  it("is the default: Ask placeholder, Ask chips and the switch", async () => {
    fakeNow();
    await boot({ askMode: "ask" });
    expect($(".composer-input").getAttribute("placeholder")).toBe("Ask about tonight's run or any earlier one");
    expect($$(".chip-btn").map((b) => b.textContent)).toEqual(["What is the crew doing now?", "What needs me?", "Summarise last night", "How many tokens are left?"]);
    expect($('.mode-btn[data-mode="ask"]').getAttribute("aria-pressed")).toBe("true");
    expect($('.mode-btn[data-mode="task"]').getAttribute("aria-pressed")).toBe("false");
  });

  it("remembers a switch to Task and brings the old behaviour back", async () => {
    fakeNow();
    await boot({ askMode: "ask" });
    $('.mode-btn[data-mode="task"]').click();
    expect(storage.getItem("moonlighter.askMode")).toBe("task");
    expect($(".composer-input").getAttribute("placeholder")).toBe("Describe a task for the crew…");
    expect($$(".chip-btn")[0].textContent).toBe("Add tests for the budget package");
    $('.mode-btn[data-mode="ask"]').click();
    expect(storage.getItem("moonlighter.askMode")).toBe("ask");
    expect(text(".lede")).toBe("What would you like to know about the runs?");
  });

  it("sends the question with the token and shows the answer as plain text", async () => {
    fakeNow();
    const fake = askFetch(() => ({ status: 200, body: { answer: `Line one\nLine two ${EVIL}`, sessionId: "s1" } }));
    await boot({ askMode: "ask", fetch: fake.fetch });
    type($(".composer-input"), "  What needs me?  ");
    press($(".composer-input"), "Enter");
    await settle();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.url).toBe("/api/ask");
    expect(fake.calls[0]!.init.method).toBe("POST");
    expect(fake.calls[0]!.init.headers.authorization).toBe("Bearer A");
    expect(JSON.parse(fake.calls[0]!.init.body)).toEqual({ question: "What needs me?" });
    expect(fake.server.only("POST", "commands")).toHaveLength(0);
    expect($$(".ask-user").map((n) => n.textContent)).toEqual(["What needs me?"]);
    expect(text(".ask-assistant")).toBe(`Line one Line two ${EVIL}`);
    expect($(".ask-log img")).toBeNull();
    expect($(".ask-pending")).toBeNull();
    expect($(".composer-input").value).toBe("");
  });

  it("shows an assistant answer as Markdown while user and error messages stay plain text", async () => {
    fakeNow();
    const markdown = "**bold**\n\n| a | b |\n|---|---|\n| 1 | 2 |";
    const fake = askFetch(() => ({ status: 200, body: { answer: markdown, sessionId: "s1" } }));
    await boot({ askMode: "ask", fetch: fake.fetch });
    type($(".composer-input"), "**bold**");
    press($(".composer-input"), "Enter");
    await settle();
    expect($(".ask-assistant strong").textContent).toBe("bold");
    expect($(".ask-assistant table")).not.toBeNull();
    expect($(".ask-assistant .md-bubble")).not.toBeNull();
    expect($(".ask-user strong")).toBeNull();
    expect($(".ask-user").textContent).toBe("**bold**");
  });

  it("keeps an error message as plain text", async () => {
    fakeNow();
    const fake = askFetch(() => ({ status: 429, body: { error: "**bold** | a |" } }));
    await boot({ askMode: "ask", fetch: fake.fetch });
    type($(".composer-input"), "Again");
    press($(".composer-input"), "Enter");
    await settle();
    expect($(".ask-error strong")).toBeNull();
    expect($(".ask-error table")).toBeNull();
    expect($(".ask-error").textContent).toContain("Could not answer");
  });

  it("shows Thinking while it waits", async () => {
    fakeNow();
    let release: (value: unknown) => void = () => undefined;
    const server = fakeServer();
    const fetch = async (url: string, init: any) => {
      if (!url.startsWith("/api/")) return server.fetch(url, init);
      await new Promise((resolve) => (release = resolve));
      return { status: 200, text: async () => JSON.stringify({ answer: "Done", sessionId: null }) };
    };
    await boot({ askMode: "ask", fetch });
    type($(".composer-input"), "Hello?");
    press($(".composer-input"), "Enter");
    await settle();
    expect(text(".ask-pending")).toContain("Thinking");
    release(null);
    await settle();
    expect(text(".ask-assistant")).toBe("Done");
  });

  it("sends the open session id", async () => {
    fakeNow();
    const fake = askFetch(() => ({ status: 200, body: { answer: "ok", sessionId: "s1" } }));
    const { app } = await boot({ askMode: "ask", fetch: fake.fetch });
    app.store.navigate({ name: "session", id: "s1" });
    await settle();
    type($(".composer-input"), "How many tokens are left?");
    press($(".composer-input"), "Enter");
    await settle();
    expect(JSON.parse(fake.calls[0]!.init.body)).toEqual({ question: "How many tokens are left?", sessionId: "s1" });
  });

  it("explains a failure and keeps the text for another try", async () => {
    fakeNow();
    const fake = askFetch(() => ({ status: 429, body: { error: "Too many questions, wait a minute" } }));
    await boot({ askMode: "ask", fetch: fake.fetch });
    type($(".composer-input"), "Again");
    press($(".composer-input"), "Enter");
    await settle();
    expect(text(".ask-error")).toBe("Could not answer: Too many questions, wait a minute");
    expect($(".composer-input").value).toBe("Again");
  });

  it("goes back to sign-in on a 401", async () => {
    fakeNow();
    const fake = askFetch(() => ({ status: 401, body: { error: "Sign in again" } }));
    await boot({ askMode: "ask", fetch: fake.fetch });
    type($(".composer-input"), "Who am I?");
    press($(".composer-input"), "Enter");
    await settle();
    expect($("#email")).not.toBeNull();
    expect(storage.getItem(SESSION_KEY)).toBeNull();
  });

  it("refuses a question over 500 characters", async () => {
    fakeNow();
    const fake = askFetch(() => ({ status: 200, body: { answer: "x" } }));
    await boot({ askMode: "ask", fetch: fake.fetch });
    type($(".composer-input"), "q".repeat(501));
    press($(".composer-input"), "Enter");
    await settle();
    expect(fake.calls).toHaveLength(0);
    expect(text("#toasts")).toContain("at most 500");
  });
});
