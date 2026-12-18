// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as any).__MOONLIGHTER_TEST__ = true;
const path = "../public/app.js";
const { createApp, defaultDeviceName, tokenFromInput, registerServiceWorker }: any = await import(/* @vite-ignore */ path);

const html = readFileSync(join(import.meta.dirname, "..", "public", "index.html"), "utf8");
const body = /<body>([\s\S]*)<\/body>/.exec(html)![1]!;
const doc = (globalThis as any).document;
const win = (globalThis as any).window;
const $ = (id: string) => doc.getElementById(id);
const flush = () => new Promise((r) => setTimeout(r, 0));

const EVIL = "<img src=x onerror=alert(1)>";
const AT = "2026-12-18T00:00:00.000Z";
const clock = { t: Date.parse("2026-12-18T00:10:00Z") };

const tonight = {
  night: { id: "n1", status: "running", startedAt: AT, budgetTokens: 1000 },
  running: true,
  current: { taskId: "t3", title: `Third ${EVIL}`, step: "branch" },
  tasks: [
    { id: "t1", title: EVIL, status: "done", tokens: 1_234 },
    { id: "t2", title: "Two", status: "needs_you", tokens: 50 },
    { id: "t3", title: "Third", status: "running", tokens: 0 },
    { id: "t4", title: "Four", status: "waiting", tokens: 0 },
  ],
  events: [
    { at: AT, kind: "step.start", detail: "t1 branch" },
    { at: AT, kind: "error", detail: `t2: ${EVIL}` },
    { at: "2026-12-18T00:05:00.000Z", kind: "retry", detail: "t3: lint failed" },
  ],
};
const budget = {
  budgetTokens: 1_500_000,
  spentTokens: 150,
  toppedUpTokens: 500,
  remainingTokens: 1_499_850,
  estimated: true,
  tasks: [
    { id: "t1", title: EVIL, estimatedTokens: 100, actualTokens: 120 },
    { id: "t2", title: "Two", estimatedTokens: 200, actualTokens: null },
  ],
  forecast: { fits: ["t2"], dropped: ["t3", "t4"], topUpNeeded: 300 },
};
const needs = {
  items: [
    { id: "t2", kind: "needs_you", title: `Two ${EVIL}`, detail: "unclear spec", actions: [] },
    {
      id: "topup",
      kind: "topup",
      title: "More tokens needed",
      detail: "300 more tokens",
      actions: [
        { label: "Approve 300 tokens", endpoint: "/api/topup", body: { tokens: 300 } },
        { label: "Evil", endpoint: "https://evil.test/x", body: {} },
      ],
    },
    { id: "t5", kind: "dropped", title: "Five", detail: "did not fit", actions: [] },
  ],
};

interface Opts {
  key?: boolean;
  hash?: string;
  data?: Record<string, unknown>;
  name?: string;
}

const apps: any[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fakeClient(opts: Opts = {}) {
  const state = { key: opts.key ?? true, onEvent: (_e: unknown) => {}, onState: (_s: string) => {}, closed: 0, unpaired: [] as (() => void)[] };
  const data: Record<string, any> = { "/api/tonight": tonight, "/api/budget": budget, "/api/needs": needs, ...opts.data };
  const client = {
    state,
    hasKey: () => state.key,
    clearKey: vi.fn(() => void (state.key = false)),
    deviceName: () => opts.name ?? "",
    onUnpaired: (fn: () => void) => void state.unpaired.push(fn),
    pair: vi.fn(async (_t: string, _n: string) => void (state.key = true)),
    get: vi.fn(async (p: string) => {
      const value = data[p];
      if (value instanceof Error) throw value;
      return value;
    }),
    post: vi.fn(async (_p: string, _b?: unknown) => ({ ok: true, running: true }) as any),
    stream: vi.fn((onEvent: (e: unknown) => void, onState: (s: string) => void) => {
      state.onEvent = onEvent;
      state.onState = onState;
      return () => void state.closed++;
    }),
  };
  return client;
}

async function boot(opts: Opts = {}) {
  doc.body.innerHTML = body;
  win.location.hash = opts.hash ?? "";
  const client = fakeClient(opts);
  const app = createApp({ document: doc, window: win, client, now: () => clock.t });
  apps.push(app);
  await app.start();
  await flush();
  return { client, app };
}

const type = (id: string, value: string) => {
  const el = $(id);
  el.value = value;
  el.dispatchEvent(new win.Event("input"));
};

describe("pairing", () => {
  it("shows the pairing screen with instructions when there is no key", async () => {
    await boot({ key: false });
    expect($("pair-screen").hidden).toBe(false);
    expect($("pair-screen").textContent).toContain("Run moonlighter pair on your computer and scan the QR code.");
    expect($("tabbar").hidden).toBe(true);
    expect($("device-name").value).not.toBe("");
    expect($("device-name").maxLength).toBe(40);
  });

  it("pairs from a pasted link, then shows the app", async () => {
    const { client } = await boot({ key: false, name: "My phone" });
    $("pair-input").value = "http://100.1.2.3:8787/#pair=tok_123-x";
    $("pair-btn").click();
    await flush();
    expect(client.pair).toHaveBeenCalledWith("tok_123-x", "My phone");
    expect($("pair-screen").hidden).toBe(true);
    expect($("tabbar").hidden).toBe(false);
    expect($("settings-btn").hidden).toBe(false);
    expect(client.get).toHaveBeenCalledWith("/api/tonight");
    expect(client.stream).toHaveBeenCalled();
  });

  it("pairs from a bare token and trims the device name", async () => {
    const { client } = await boot({ key: false });
    $("device-name").value = "  Kitchen tablet ";
    $("pair-input").value = " baretoken ";
    $("pair-btn").click();
    await flush();
    expect(client.pair).toHaveBeenCalledWith("baretoken", "Kitchen tablet");
  });

  it("reads #pair= once, removes it from the address bar, pairs and shows the app", async () => {
    const replace = vi.spyOn(win.history, "replaceState");
    const { client } = await boot({ key: false, hash: "#pair=abcDEF123" });
    expect(replace.mock.calls[0]![2]).not.toContain("pair");
    expect(client.pair).toHaveBeenCalledTimes(1);
    expect(client.pair.mock.calls[0]![0]).toBe("abcDEF123");
    expect($("tabbar").hidden).toBe(false);
  });

  it("shows the server's message when pairing fails, and asks for input when empty", async () => {
    const { client } = await boot({ key: false });
    $("pair-btn").click();
    await flush();
    expect($("pair-error").hidden).toBe(false);
    expect($("pair-error").textContent).toContain("Paste the pairing link");
    client.pair.mockRejectedValueOnce(new Error("pairing token is wrong, expired or already used"));
    $("pair-input").value = "bad";
    $("pair-btn").click();
    await flush();
    expect($("pair-error").textContent).toBe("pairing token is wrong, expired or already used");
    expect($("pair-btn").disabled).toBe(false);
    expect($("tabbar").hidden).toBe(true);
    // A link whose hash is not a pairing hash gives no token.
    $("pair-input").value = "http://x/#tonight";
    $("pair-btn").click();
    await flush();
    expect(client.pair).toHaveBeenCalledTimes(1);
  });

  it("helpers", () => {
    expect(defaultDeviceName("Mozilla/5.0 (iPhone; CPU)")).toBe("iPhone");
    expect(defaultDeviceName("Mozilla/5.0 (iPad)")).toBe("iPad");
    expect(defaultDeviceName("Mozilla/5.0 (Linux; Android 14)")).toBe("Android phone");
    expect(defaultDeviceName("x")).toBe("phone");
    expect(defaultDeviceName(undefined)).toBe("phone");
    expect(tokenFromInput("#pair=abc")).toBe("abc");
    expect(tokenFromInput("  plain  ")).toBe("plain");
    expect(tokenFromInput("http://x/#bad")).toBe("");
    expect(tokenFromInput(null)).toBe("");
  });

  it("registers the service worker only when it exists", async () => {
    const register = vi.fn().mockResolvedValue({});
    expect(await registerServiceWorker({ serviceWorker: { register } })).toBe(true);
    expect(register).toHaveBeenCalledWith("sw.js");
    expect(await registerServiceWorker({ serviceWorker: { register: vi.fn().mockRejectedValue(new Error("x")) } })).toBe(false);
    expect(await registerServiceWorker({})).toBe(false);
    expect(await registerServiceWorker(undefined)).toBe(false);
  });
});

describe("screens", () => {
  it("renders Tonight with textContent only", async () => {
    await boot();
    expect($("night-pill").textContent).toContain("Running");
    expect($("current").textContent).toBe(`Now: Third ${EVIL} \u2014 branch`);
    const items = [...$("task-list").children];
    expect(items).toHaveLength(4);
    expect(items[0].textContent).toContain(EVIL);
    expect(items[0].textContent).toContain("1,234 tokens");
    expect(items[0].textContent).toContain("Done");
    expect(items[1].textContent).toContain("Needs you");
    expect(items[3].textContent).toContain("Waiting");
    // Nothing from the API became an element.
    expect(doc.querySelectorAll("img").length).toBe(0);
    expect(doc.body.querySelector("[onerror]")).toBeNull();
    const timeline = $("timeline").textContent;
    expect(timeline).toContain("Retrying a task");
    expect(timeline).toContain("lint failed");
    expect(timeline).toContain(EVIL);
    expect(timeline).not.toContain("step.start");
    expect(timeline).not.toContain("t1 branch");
    // Newest first.
    expect($("timeline").children[0].textContent).toContain("Retrying");
    expect($("timeline").children[0].textContent).toContain("5 min ago");
  });

  it("shows the empty states for no night", async () => {
    await boot({ data: { "/api/tonight": { night: null, running: false, current: null, tasks: [], events: [] } } });
    expect($("night-pill").textContent).toContain("No night yet");
    expect($("current").textContent).toBe("No task running.");
    expect($("task-list").textContent).toBe("No tasks.");
    expect($("timeline").textContent).toBe("No events yet.");
    expect($("stop-btn").disabled).toBe(true);
  });

  it("renders Budget: numbers, chart, table and forecast", async () => {
    await boot();
    expect($("b-spent").textContent).toBe("150");
    expect($("b-budget").textContent).toBe("1.5M");
    expect($("b-remaining").textContent).toBe("1.5M");
    expect($("b-topped").textContent).toBe("500");
    expect($("b-estimated").hidden).toBe(false);
    const svg = $("chart").querySelector("svg");
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.getAttribute("aria-label")).toContain("2 tasks");
    expect(svg.querySelector("title").textContent).toContain("Burn-down chart");
    expect(svg.querySelector(".estimate-line")).not.toBeNull();
    expect(svg.querySelector(".actual-line")).not.toBeNull();
    expect(svg.querySelector(".budget-line")).not.toBeNull();
    expect(svg.textContent).toContain("Tasks (in order)");
    expect(svg.textContent).toContain("Tokens");
    const rows = [...$("budget-rows").children];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain(EVIL);
    expect(rows[0].textContent).toContain("120");
    expect(rows[1].textContent).toContain("\u2013");
    expect($("forecast").textContent).toContain("1 waiting task(s) fit");
    expect($("forecast").textContent).toContain("2 will be dropped");
    expect($("forecast").textContent).toContain("300 more tokens");
    expect(doc.querySelectorAll("img").length).toBe(0);
  });

  it("renders Budget with zero tasks and no budget", async () => {
    const empty = { budgetTokens: 0, spentTokens: 0, toppedUpTokens: 0, remainingTokens: 0, estimated: false, tasks: [], forecast: { fits: [], dropped: [], topUpNeeded: 0 } };
    await boot({ data: { "/api/budget": empty } });
    const svg = $("chart").querySelector("svg");
    expect(svg.getAttribute("aria-label")).toContain("no tasks yet");
    expect(svg.querySelector(".estimate-line")).toBeNull();
    expect(svg.querySelector(".budget-line")).toBeNull();
    expect($("budget-rows").textContent).toBe("No tasks.");
    expect($("forecast").textContent).toContain("No top-up needed");
    expect($("b-estimated").hidden).toBe(true);
  });

  it("draws no actual line when no task has an actual figure, and copes with a missing forecast", async () => {
    const odd = { ...budget, tasks: [{ id: "a", title: "A", estimatedTokens: 10, actualTokens: null }], forecast: undefined };
    await boot({ data: { "/api/budget": odd } });
    expect($("chart").querySelector(".actual-line")).toBeNull();
    expect($("chart").querySelector(".estimate-line")).not.toBeNull();
  });

  it("renders Needs you with actions, drops foreign endpoints, and the empty state", async () => {
    await boot();
    expect($("needs-empty").hidden).toBe(true);
    expect($("needs-badge").textContent).toBe("3");
    const cards = [...$("needs-list").children];
    expect(cards).toHaveLength(3);
    expect(cards[0].textContent).toContain(EVIL);
    expect(cards[2].textContent).toContain("Not started");
    const buttons = [...$("needs-list").querySelectorAll("button")].map((b: any) => b.textContent);
    expect(buttons).toEqual(["Approve 300 tokens"]);
    expect(doc.querySelectorAll("img").length).toBe(0);

    await boot({ data: { "/api/needs": { items: [] } } });
    expect($("needs-empty").hidden).toBe(false);
    expect($("needs-empty").textContent).toBe("Nothing needs you.");
    expect($("needs-badge").hidden).toBe(true);
  });

  it("posts a needs action, disables the button while sending and shows success or the error", async () => {
    const { client } = await boot();
    let release: () => void = () => {};
    client.post.mockImplementationOnce(() => new Promise((r) => (release = () => r({ ok: true }))));
    const button = $("needs-list").querySelector("button");
    button.click();
    await flush();
    expect(client.post).toHaveBeenCalledWith("/api/topup", { tokens: 300 });
    expect(button.disabled).toBe(true);
    release();
    await flush();
    expect($("needs-list").textContent).toContain("Sent.");
  });

  it("shows the error of a needs action and lets it be tried again", async () => {
    const { client } = await boot();
    client.post.mockRejectedValueOnce(new Error("tokens must be a whole number from 1 to 10000000"));
    const button = $("needs-list").querySelector("button");
    button.click();
    await flush();
    expect($("needs-list").textContent).toContain("tokens must be a whole number");
    expect(button.disabled).toBe(false);
  });
});

describe("tabs", () => {
  it("switches tabs by click and hash, keeping aria-selected in step", async () => {
    const replace = vi.spyOn(win.history, "replaceState");
    await boot();
    expect($("panel-tonight").hidden).toBe(false);
    expect($("panel-budget").hidden).toBe(true);
    $("tab-budget").click();
    expect($("panel-budget").hidden).toBe(false);
    expect($("panel-tonight").hidden).toBe(true);
    expect($("tab-budget").getAttribute("aria-selected")).toBe("true");
    expect($("tab-tonight").getAttribute("aria-selected")).toBe("false");
    expect(replace).toHaveBeenCalledWith(null, "", "#budget");
    win.location.hash = "#compose";
    win.dispatchEvent(new win.Event("hashchange"));
    expect($("panel-compose").hidden).toBe(false);
    win.location.hash = "#nonsense";
    win.dispatchEvent(new win.Event("hashchange"));
    expect($("panel-tonight").hidden).toBe(false);
  });

  it("starts on the tab named in the hash", async () => {
    await boot({ hash: "#needs" });
    expect($("panel-needs").hidden).toBe(false);
    expect($("panel-tonight").hidden).toBe(true);
  });

  it("ignores hash changes on the pairing screen", async () => {
    await boot({ key: false });
    win.location.hash = "#budget";
    win.dispatchEvent(new win.Event("hashchange"));
    expect($("panel-budget").hidden).toBe(true);
  });
});

describe("actions", () => {
  it("asks for confirmation before stopping, and posts only after yes", async () => {
    const { client } = await boot();
    $("stop-btn").click();
    expect($("confirm-dialog").hidden).toBe(false);
    expect($("confirm-text").textContent).toContain("Stop after the current task?");
    $("confirm-no").click();
    expect($("confirm-dialog").hidden).toBe(true);
    expect(client.post).not.toHaveBeenCalled();

    $("stop-btn").click();
    $("confirm-yes").click();
    await flush();
    expect(client.post).toHaveBeenCalledWith("/api/stop", {});
    expect($("confirm-dialog").hidden).toBe(true);
    expect($("stop-result").textContent).toContain("finishes the current task");
  });

  it("explains when no night is running, and shows a stop error", async () => {
    const { client } = await boot();
    client.post.mockResolvedValueOnce({ ok: true, running: false });
    $("stop-btn").click();
    $("confirm-yes").click();
    await flush();
    expect($("stop-result").textContent).toContain("No night is running");
    client.post.mockRejectedValueOnce(new Error("Cannot reach the server."));
    $("stop-btn").disabled = false;
    $("stop-btn").click();
    $("confirm-yes").click();
    await flush();
    expect($("stop-result").textContent).toBe("Cannot reach the server.");
    expect($("stop-btn").disabled).toBe(false);
  });

  it("closes dialogs with Escape", async () => {
    await boot();
    $("stop-btn").click();
    doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape" }));
    expect($("confirm-dialog").hidden).toBe(true);
    doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "a" }));
    $("settings-btn").click();
    doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape" }));
    expect($("settings-sheet").hidden).toBe(true);
  });

  it("posts the right body for each top-up preset", async () => {
    const { client } = await boot();
    for (const [tokens, label] of [
      [100_000, "+100k"],
      [250_000, "+250k"],
      [500_000, "+500k"],
    ] as const) {
      const button = [...doc.querySelectorAll(".preset")].find((b: any) => b.textContent.startsWith(label)) as any;
      button.click();
      await flush();
      expect(client.post).toHaveBeenLastCalledWith("/api/topup", { tokens });
      expect($("topup-result").textContent).toContain("requested");
      expect($("topup-result").textContent).toContain("when it is waiting");
    }
    client.post.mockRejectedValueOnce(new Error("tokens must be a whole number from 1 to 10000000"));
    doc.querySelector(".preset").click();
    await flush();
    expect($("topup-result").textContent).toContain("tokens must be");
    expect(doc.querySelector(".preset").disabled).toBe(false);
  });
});

describe("compose", () => {
  it("counts, limits and sends; says the note is saved and not acted on", async () => {
    const { client } = await boot();
    expect($("compose-send").disabled).toBe(true);
    expect($("compose-count").textContent).toBe("0 / 2000");
    type("compose-text", "   ");
    expect($("compose-send").disabled).toBe(true);
    type("compose-text", "x".repeat(2001));
    expect($("compose-send").disabled).toBe(true);
    expect($("compose-count").textContent).toContain("2001 / 2000");
    expect($("compose-count").textContent).toContain("too long");
    type("compose-text", "x".repeat(2000));
    expect($("compose-send").disabled).toBe(false);
    type("compose-text", "Please look at flaky tests");
    expect($("compose-count").textContent).toBe("26 / 2000");
    expect($("kind-instruction").getAttribute("aria-pressed")).toBe("true");

    $("compose-send").click();
    await flush();
    expect(client.post).toHaveBeenCalledWith("/api/compose", { kind: "instruction", text: "Please look at flaky tests" });
    expect($("compose-result").textContent).toBe("Saved in tonight's report. The crew does not act on it automatically yet.");
    expect($("compose-text").value).toBe("");
    expect($("compose-send").disabled).toBe(true);
  });

  it("sends a new goal when the toggle says so, and shows errors", async () => {
    const { client } = await boot();
    $("kind-goal").click();
    expect($("kind-goal").getAttribute("aria-pressed")).toBe("true");
    expect($("kind-instruction").getAttribute("aria-pressed")).toBe("false");
    type("compose-text", " ship it ");
    client.post.mockRejectedValueOnce(new Error("text must not contain control characters"));
    $("compose-send").click();
    await flush();
    expect(client.post).toHaveBeenCalledWith("/api/compose", { kind: "goal", text: "ship it" });
    expect($("compose-result").textContent).toBe("text must not contain control characters");
    expect($("compose-text").value).toBe(" ship it ");
    $("kind-instruction").click();
    expect($("kind-instruction").getAttribute("aria-pressed")).toBe("true");
  });

  it("never implies the crew acts on a note", async () => {
    await boot();
    const text = doc.body.textContent;
    expect(text).toContain("does not act on them automatically yet");
    expect(text).not.toMatch(/will (act|run|do)|crew (will|is going to) act/i);
  });
});

describe("live updates", () => {
  it("appends stream events to the timeline, dedupes, and throttles refreshes to once per second; polls every 10 s", async () => {
    vi.useFakeTimers();
    doc.body.innerHTML = body;
    win.location.hash = "";
    const client = fakeClient();
    const app = createApp({ document: doc, window: win, client, now: () => clock.t });
    apps.push(app);
    await app.start();
    await vi.advanceTimersByTimeAsync(0);
    const initial = client.get.mock.calls.length;
    expect(initial).toBe(3);

    const fresh = { at: "2026-12-18T00:09:00.000Z", kind: "power-pause", detail: "on battery 20%" };
    client.state.onEvent(fresh);
    client.state.onEvent(fresh);
    client.state.onEvent({ at: AT, kind: "step.start", detail: "t9 x" });
    client.state.onEvent({ at: AT });
    expect($("timeline").children[0].textContent).toContain("Paused to save power");
    expect([...$("timeline").children].filter((c: any) => c.textContent.includes("Paused")).length).toBe(1);
    expect(client.get.mock.calls.length).toBe(initial);
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.get.mock.calls.length).toBe(initial + 3);

    clock.t += 10_000;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.get.mock.calls.length).toBeGreaterThanOrEqual(initial + 6);
    app.stopLive();
    expect(client.state.closed).toBe(1);
    const calls = client.get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.get.mock.calls.length).toBe(calls);
  });

  it("keeps only the last 50 shown events", async () => {
    const many = Array.from({ length: 70 }, (_, i) => ({ at: `2026-12-18T00:${String(i % 60).padStart(2, "0")}:${String(Math.floor(i / 60)).padStart(2, "0")}.000Z`, kind: "retry", detail: `n${i}` }));
    await boot({ data: { "/api/tonight": { ...tonight, events: many } } });
    expect($("timeline").children).toHaveLength(50);
  });

  it("shows the offline banner when the stream drops or the server cannot be reached", async () => {
    const { client, app } = await boot();
    expect($("offline-banner").hidden).toBe(true);
    client.state.onState("offline");
    expect($("offline-banner").hidden).toBe(false);
    client.state.onState("live");
    expect($("offline-banner").hidden).toBe(true);
    client.get.mockRejectedValue(Object.assign(new Error("Cannot reach the server."), { status: 0 }));
    await app.refreshAll();
    expect($("offline-banner").hidden).toBe(false);
    const all: Record<string, unknown> = { "/api/tonight": tonight, "/api/budget": budget, "/api/needs": needs };
    client.get.mockImplementation(async (p: string) => all[p]);
    await app.refreshAll();
    expect($("offline-banner").hidden).toBe(true);
  });

  it("ignores a refresh that finishes after the app was left", async () => {
    const { client, app } = await boot();
    client.get.mockClear();
    const pending = app.refreshAll();
    $("settings-btn").click();
    $("unpair-btn").click();
    await pending;
    expect($("pair-screen").hidden).toBe(false);
  });
});

describe("settings and unpair", () => {
  it("shows the device name and API address, and unpairs", async () => {
    const { client } = await boot({ name: "Pixel" });
    $("settings-btn").click();
    expect($("settings-sheet").hidden).toBe(false);
    expect($("settings-name").textContent).toBe("Pixel");
    expect($("settings-api").textContent).toBe(win.location.origin);
    $("settings-close").click();
    expect($("settings-sheet").hidden).toBe(true);

    $("settings-btn").click();
    $("unpair-btn").click();
    expect(client.clearKey).toHaveBeenCalled();
    expect($("settings-sheet").hidden).toBe(true);
    expect($("pair-screen").hidden).toBe(false);
    expect($("tabbar").hidden).toBe(true);
    expect($("settings-btn").hidden).toBe(true);
    expect(client.state.closed).toBe(1);
    expect($("task-list").textContent).not.toBe("");
  });

  it("falls back to a generic name in settings", async () => {
    await boot();
    $("settings-btn").click();
    expect($("settings-name").textContent).toBe("phone");
  });

  it("shows the pairing screen when the server rejects the key", async () => {
    const { client } = await boot();
    client.state.unpaired[0]!();
    expect($("pair-screen").hidden).toBe(false);
    expect($("pair-error").textContent).toContain("no longer paired");
    // Already on the pairing screen: nothing changes.
    $("pair-error").textContent = "kept";
    client.state.unpaired[0]!();
    expect($("pair-error").textContent).toBe("kept");
  });
});
