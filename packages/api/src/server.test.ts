import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request, get as httpGet, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@moonlighter/agents";
import { Ledger, STOP_FLAG, inboxDir, takeInbox } from "@moonlighter/daemon";
import { addDevice, createPairingToken, devicesFile, listDevices } from "./pairing.ts";
import { createServer, type PhoneServer } from "./server.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-api-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

const task = (id: string, estimatedTokens = 100): Task =>
  ({ id, kind: "sonar-fix", title: `Title ${id}`, risk: "low", path: "src/a.ts", prompt: "p", value: 1, estimatedTokens }) as Task;

const done = { status: "done", branch: "b", sha: "abcdef1234567", files: ["a.ts"], gate: { status: "passed", pr: 1, url: "u" } };

let count = 0;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Harness {
  stateDir: string;
  ledgerPath: string;
  publicDir: string;
  base: string;
  port: number;
  clock: { t: number };
  /** A writer connection to the ledger the server reads. */
  ledger: () => Ledger;
  key: () => string;
  server: PhoneServer;
}

async function start(extra: { publicDir?: string; withPublic?: boolean; pollMs?: number } = {}): Promise<Harness> {
  const dir = join(root, `h${count++}`);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const publicDir = extra.publicDir ?? join(dir, "public");
  if (extra.withPublic !== false && !extra.publicDir) {
    mkdirSync(join(publicDir, "sub"), { recursive: true });
    writeFileSync(join(publicDir, "index.html"), "<h1>hi</h1>");
    writeFileSync(join(publicDir, "app.js"), "1");
    writeFileSync(join(publicDir, "style.css"), "a{}");
    writeFileSync(join(publicDir, "sub", "data.json"), "{}");
    writeFileSync(join(publicDir, "icon.svg"), "<svg/>");
    writeFileSync(join(publicDir, "icon.png"), "png");
    writeFileSync(join(publicDir, "app.webmanifest"), "{}");
    writeFileSync(join(publicDir, "blob.bin"), "x");
  }
  writeFileSync(join(dir, "secret.txt"), "SECRET");
  const clock = { t: Date.parse("2026-12-18T00:00:00Z") };
  const ledgerPath = join(stateDir, "ledger.db");
  const server = createServer({ stateDir, ledgerPath, host: "127.0.0.1", port: 0, publicDir, now: () => clock.t, pollMs: extra.pollMs ?? 20 });
  const { port } = await server.listen();
  cleanups.push(() => server.close());
  const writers: Ledger[] = [];
  cleanups.push(() => writers.forEach((w) => w.close()));
  let key: string | null = null;
  return {
    stateDir,
    ledgerPath,
    publicDir,
    port,
    base: `http://127.0.0.1:${port}`,
    clock,
    server,
    ledger: () => {
      const w = new Ledger(ledgerPath);
      writers.push(w);
      return w;
    },
    key: () => (key ??= addDevice(stateDir, "test phone", clock.t)),
  };
}

async function call(h: Harness, path: string, init: { method?: string; key?: string | null; body?: unknown; raw?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const key = init.key === undefined ? h.key() : init.key;
  if (key) headers.authorization = `Bearer ${key}`;
  const method = init.method ?? "GET";
  const response = await fetch(`${h.base}${path}`, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : (init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body))),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON.
  }
  return { status: response.status, headers: response.headers, text, json };
}

/** Raw request, so the path reaches the server exactly as written. */
function rawGet(h: Harness, path: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port: h.port, path, method: "GET" }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    })
      .once("error", reject)
      .end();
  });
}

async function until(condition: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  expect(condition()).toBe(true);
}

/** Populates a running night: one done, one needs_you, one running, one waiting task. */
async function populate(h: Harness, extra: { status?: "finished" } = {}): Promise<void> {
  const ledger = h.ledger();
  ledger.createNight({ id: "n1", startedAt: "2026-12-18T00:00:00.000Z", budgetTokens: 1000, tasks: [task("t1"), task("t2"), task("t3"), task("t4")] });
  ledger.event("n1", "night.start", "4 tasks");
  await ledger.once("n1", "t1", "record", async () => done);
  ledger.addSpend("n1", "t1", 100, false);
  await ledger.once("n1", "t2", "record", async () => ({ status: "needs_you", reason: "unclear spec" }));
  ledger.addSpend("n1", "t2", 50, true);
  await ledger.once("n1", "t3", "branch", async () => "x");
  if (extra.status) ledger.setNightStatus("n1", extra.status);
}

describe("basics", () => {
  it("answers /health without a key, with security headers and no-store JSON", async () => {
    const h = await start();
    const res = await call(h, "/health", { key: null });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("answers an unknown route with a JSON 404 and a wrong method on a non-API path too", async () => {
    const h = await start();
    const res = await call(h, "/api/nothing");
    expect(res.status).toBe(404);
    expect(res.json).toEqual({ error: "not found" });
    expect((await call(h, "/something", { method: "POST", key: null })).status).toBe(404);
    expect((await call(h, "/api/tonight", { method: "DELETE" })).status).toBe(404);
  });

  it("reports a bind failure from listen", async () => {
    const h = await start();
    const other = createServer({ stateDir: h.stateDir, ledgerPath: h.ledgerPath, host: "127.0.0.1", port: h.port });
    await expect(other.listen()).rejects.toThrow();
    await other.close();
  });

  it("closes cleanly twice", async () => {
    const h = await start();
    await expect(h.server.close()).resolves.toBeUndefined();
    await expect(h.server.close()).resolves.toBeUndefined();
  });
});

describe("pairing over HTTP", () => {
  const pairBody = (token: string, name = "Pixel") => ({ token, name });

  it("pairs once: returns a device key that then works, and the token is single use", async () => {
    const h = await start();
    const { token } = createPairingToken(h.stateDir, h.clock.t);
    const res = await call(h, "/api/pair", { method: "POST", key: null, body: pairBody(token, "x".repeat(60)) });
    expect(res.status).toBe(200);
    const key = res.json.deviceKey as string;
    expect(Buffer.from(key, "base64url")).toHaveLength(32);
    expect(listDevices(h.stateDir)[0]!.name).toHaveLength(40);
    expect(readFileSync(devicesFile(h.stateDir), "utf8")).not.toContain(key);
    expect((await call(h, "/api/tonight", { key })).status).toBe(200);

    const reuse = await call(h, "/api/pair", { method: "POST", key: null, body: pairBody(token) });
    expect(reuse.status).toBe(401);
    expect(listDevices(h.stateDir)).toHaveLength(1);
  });

  it("gives the same 401 message for wrong, expired and reused tokens", async () => {
    const h = await start();
    const wrong = await call(h, "/api/pair", { method: "POST", key: null, body: pairBody("nope") });
    const first = createPairingToken(h.stateDir, h.clock.t);
    h.clock.t += 5 * 60_000 + 1;
    const expired = await call(h, "/api/pair", { method: "POST", key: null, body: pairBody(first.token) });
    const second = createPairingToken(h.stateDir, h.clock.t);
    await call(h, "/api/pair", { method: "POST", key: null, body: pairBody(second.token) });
    const reused = await call(h, "/api/pair", { method: "POST", key: null, body: pairBody(second.token) });
    for (const res of [wrong, expired, reused]) expect(res.status).toBe(401);
    expect(new Set([wrong.json.error, expired.json.error, reused.json.error]).size).toBe(1);
  });

  it("rejects a missing token, bad JSON and an oversized body", async () => {
    const h = await start();
    expect((await call(h, "/api/pair", { method: "POST", key: null, body: {} })).status).toBe(401);
    expect((await call(h, "/api/pair", { method: "POST", key: null, raw: "{" })).status).toBe(400);
    expect((await call(h, "/api/pair", { method: "POST", key: null, raw: "x".repeat(20_000) })).status).toBe(413);
  });

  it("answers 429 after 5 failures, even for the right token, until a minute has passed", async () => {
    const h = await start();
    const { token } = createPairingToken(h.stateDir, h.clock.t);
    for (let i = 0; i < 5; i++) expect((await call(h, "/api/pair", { method: "POST", key: null, body: pairBody("bad") })).status).toBe(401);
    const blocked = await call(h, "/api/pair", { method: "POST", key: null, body: pairBody(token) });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("60");
    h.clock.t += 60_000;
    const { token: fresh } = createPairingToken(h.stateDir, h.clock.t);
    expect((await call(h, "/api/pair", { method: "POST", key: null, body: pairBody(fresh) })).status).toBe(200);
  });
});

describe("auth", () => {
  const routes: [string, string][] = [
    ["GET", "/api/tonight"],
    ["GET", "/api/budget"],
    ["GET", "/api/needs"],
    ["GET", "/api/events"],
    ["POST", "/api/topup"],
    ["POST", "/api/stop"],
    ["POST", "/api/compose"],
    ["GET", "/api/unknown"],
  ];

  it.each(routes)("%s %s needs a device key", async (method, path) => {
    const h = await start();
    h.key();
    expect((await call(h, path, { method, key: null, body: {} })).status).toBe(401);
    expect((await call(h, path, { method, key: "wrong", body: {} })).status).toBe(401);
    expect((await call(h, `${path}?key=wrong`, { method, key: null, body: {} })).status).toBe(401);
  });

  it("accepts the key in the query on the event stream only", async () => {
    const h = await start();
    const key = h.key();
    expect((await call(h, `/api/tonight?key=${key}`, { key: null })).status).toBe(401);
    const stream = openStream(h, { query: `?key=${key}` });
    await until(() => stream.status === 200);
    stream.close();
  });

  it("stops working for a revoked device", async () => {
    const h = await start();
    const key = h.key();
    expect((await call(h, "/api/tonight")).status).toBe(200);
    rmSync(devicesFile(h.stateDir));
    expect((await call(h, "/api/tonight", { key })).status).toBe(401);
  });
});

describe("GET /api/tonight", () => {
  it("answers night: null before any ledger exists, then picks the ledger up lazily", async () => {
    const h = await start();
    expect((await call(h, "/api/tonight")).json).toEqual({ night: null, running: false, current: null, tasks: [], events: [] });
    expect(existsSync(h.ledgerPath)).toBe(false);
    h.ledger();
    expect((await call(h, "/api/tonight")).json.night).toBeNull();
    await populate(h);
    expect((await call(h, "/api/tonight")).json.night).toMatchObject({ id: "n1" });
  });

  it("derives task statuses, the current step, tokens and the last 50 events", async () => {
    const h = await start();
    await populate(h);
    const ledger = h.ledger();
    for (let i = 0; i < 60; i++) ledger.event("n1", "noise", String(i));
    const { json } = await call(h, "/api/tonight");
    expect(json.night).toEqual({ id: "n1", status: "running", startedAt: "2026-12-18T00:00:00.000Z", budgetTokens: 1000 });
    expect(json.running).toBe(false);
    expect(json.current).toEqual({ taskId: "t3", title: "Title t3", step: "branch" });
    expect(json.tasks).toEqual([
      { id: "t1", title: "Title t1", status: "done", tokens: 100 },
      { id: "t2", title: "Title t2", status: "needs_you", tokens: 50 },
      { id: "t3", title: "Title t3", status: "running", tokens: 0 },
      { id: "t4", title: "Title t4", status: "waiting", tokens: 0 },
    ]);
    expect(json.events).toHaveLength(50);
    expect(json.events.at(-1)).toMatchObject({ kind: "noise", detail: "59" });
  });

  it("reports running from the daemon lock", async () => {
    const h = await start();
    writeFileSync(join(h.stateDir, "daemon.lock"), String(process.pid));
    expect((await call(h, "/api/tonight")).json.running).toBe(true);
  });

  it("maps blocked, tripwire, failed-gate and dropped tasks on a finished night", async () => {
    const h = await start();
    const ledger = h.ledger();
    ledger.createNight({ id: "n2", startedAt: "2026-12-18T00:00:00.000Z", budgetTokens: 1000, tasks: [task("a"), task("b"), task("c"), task("d"), task("e")] });
    await ledger.once("n2", "a", "record", async () => ({ status: "blocked", violations: [] }));
    await ledger.once("n2", "b", "record", async () => ({ status: "tripwire", violations: [] }));
    await ledger.once("n2", "c", "record", async () => ({ ...done, gate: { status: "failed", pr: 2, url: "u" } }));
    await ledger.once("n2", "d", "step", async () => 1);
    ledger.setNightStatus("n2", "finished");
    const { json } = await call(h, "/api/tonight");
    expect(json.tasks.map((t: any) => t.status)).toEqual(["failed", "failed", "needs_you", "failed", "needs_you"]);
    expect(json.current).toBeNull();
  });

});

describe("GET /api/budget", () => {
  it("is zeroed without a night", async () => {
    const h = await start();
    expect((await call(h, "/api/budget")).json).toMatchObject({ budgetTokens: 0, tasks: [], forecast: { fits: [], dropped: [], topUpNeeded: 0 } });
  });

  it("shows budget, spend, top-ups, per-task tokens and the forecast", async () => {
    const h = await start();
    await populate(h);
    h.ledger().event("n1", "topup", JSON.stringify({ tokens: 250 }));
    const { json } = await call(h, "/api/budget");
    expect(json).toMatchObject({ budgetTokens: 1250, spentTokens: 150, toppedUpTokens: 250, remainingTokens: 1100, estimated: true });
    expect(json.tasks).toEqual([
      { id: "t1", title: "Title t1", estimatedTokens: 100, actualTokens: 100 },
      { id: "t2", title: "Title t2", estimatedTokens: 100, actualTokens: 50 },
      { id: "t3", title: "Title t3", estimatedTokens: 100, actualTokens: 0 },
      { id: "t4", title: "Title t4", estimatedTokens: 100, actualTokens: null },
    ]);
    expect(json.forecast).toEqual({ fits: ["t3", "t4"], dropped: [], topUpNeeded: 0 });
  });

  it("drops what does not fit and says how much would be needed", async () => {
    const h = await start();
    const ledger = h.ledger();
    ledger.createNight({ id: "n4", startedAt: "2026-12-18T00:00:00.000Z", budgetTokens: 150, tasks: [task("a"), task("b")] });
    const { json } = await call(h, "/api/budget");
    expect(json.forecast).toEqual({ fits: ["a"], dropped: ["b"], topUpNeeded: 50 });
    expect(json.estimated).toBe(false);
  });
});

describe("GET /api/needs", () => {
  it("is empty without a night", async () => {
    const h = await start();
    expect((await call(h, "/api/needs")).json).toEqual({ items: [] });
  });

  it("lists needs_you tasks and a pending top-up request with its action", async () => {
    const h = await start();
    await populate(h);
    h.ledger().event("n1", "topup-request", JSON.stringify({ needed: 300, tasks: ["t3", "t4"] }));
    const { items } = (await call(h, "/api/needs")).json;
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({ id: "t2", kind: "needs_you", title: "Title t2", detail: "unclear spec", actions: [] });
    expect(items[1]).toMatchObject({
      id: "topup",
      kind: "topup",
      actions: [{ label: expect.stringContaining("300"), endpoint: "/api/topup", body: { tokens: 300 } }],
    });
    expect(items[1].detail).toContain("300");
  });

  it("drops the top-up item once a topup or topup-expired event follows, and ignores unreadable requests", async () => {
    const h = await start();
    await populate(h);
    const ledger = h.ledger();
    ledger.event("n1", "topup-request", "garbage");
    ledger.event("n1", "topup-request", JSON.stringify({ needed: 10, tasks: [] }));
    ledger.event("n1", "topup", JSON.stringify({ tokens: 10 }));
    expect((await call(h, "/api/needs")).json.items.map((i: any) => i.kind)).toEqual(["needs_you"]);
    ledger.event("n1", "topup-request", JSON.stringify({ needed: 20, tasks: [] }));
    expect((await call(h, "/api/needs")).json.items.map((i: any) => i.kind)).toEqual(["needs_you", "topup"]);
    ledger.event("n1", "topup-expired", "no answer");
    expect((await call(h, "/api/needs")).json.items.map((i: any) => i.kind)).toEqual(["needs_you"]);
  });

  it("lists dropped tasks of a finished night", async () => {
    const h = await start();
    await populate(h, { status: "finished" });
    const kinds = (await call(h, "/api/needs")).json.items.map((i: any) => `${i.kind}:${i.id}`);
    expect(kinds).toEqual(["needs_you:t2", "dropped:t4"]);
  });
});

describe("POST routes", () => {
  it("topup posts a topup message to the inbox", async () => {
    const h = await start();
    const res = await call(h, "/api/topup", { method: "POST", body: { tokens: 500 } });
    expect(res.json).toEqual({ ok: true });
    expect(takeInbox(h.stateDir)).toEqual([{ type: "topup", tokens: 500, at: "2026-12-18T00:00:00.000Z" }]);
    expect((await call(h, "/api/topup", { method: "POST", body: { tokens: 10_000_000 } })).status).toBe(200);
  });

  it.each([0, -1, 1.5, 10_000_001, "5", null, undefined])("topup rejects tokens=%s", async (tokens) => {
    const h = await start();
    const res = await call(h, "/api/topup", { method: "POST", body: { tokens } });
    expect(res.status).toBe(400);
    expect(existsSync(inboxDir(h.stateDir))).toBe(false);
  });

  it("stop writes the stop flag and reports whether a night is running", async () => {
    const h = await start();
    expect((await call(h, "/api/stop", { method: "POST" })).json).toEqual({ ok: true, running: false });
    expect(existsSync(join(h.stateDir, STOP_FLAG))).toBe(true);
    writeFileSync(join(h.stateDir, "daemon.lock"), String(process.pid));
    expect((await call(h, "/api/stop", { method: "POST" })).json).toEqual({ ok: true, running: true });
  });

  it("compose posts a trimmed instruction message", async () => {
    const h = await start();
    const res = await call(h, "/api/compose", { method: "POST", body: { kind: "goal", text: "  line one\nline two  " } });
    expect(res.json).toEqual({ ok: true });
    expect(takeInbox(h.stateDir)).toEqual([{ type: "instruction", kind: "goal", text: "line one\nline two", at: "2026-12-18T00:00:00.000Z" }]);
    expect((await call(h, "/api/compose", { method: "POST", body: { kind: "instruction", text: "a".repeat(2000) } })).status).toBe(200);
  });

  it.each([
    ["bad kind", { kind: "wish", text: "x" }],
    ["no kind", { text: "x" }],
    ["empty", { kind: "goal", text: "" }],
    ["blank", { kind: "goal", text: "  \n " }],
    ["not a string", { kind: "goal", text: 5 }],
    ["too long", { kind: "goal", text: "a".repeat(2001) }],
    ["tab", { kind: "goal", text: "a\tb" }],
    ["escape", { kind: "goal", text: "a\u001bb" }],
    ["carriage return", { kind: "goal", text: "a\rb" }],
    ["delete", { kind: "goal", text: "a\u007fb" }],
  ])("compose rejects %s", async (_name, body) => {
    const h = await start();
    expect((await call(h, "/api/compose", { method: "POST", body })).status).toBe(400);
    expect(existsSync(inboxDir(h.stateDir))).toBe(false);
  });

  it("rejects bad JSON (400), non-object JSON (400) and a body above 16 KB (413)", async () => {
    const h = await start();
    for (const path of ["/api/topup", "/api/compose"]) {
      expect((await call(h, path, { method: "POST", raw: "{nope" })).status).toBe(400);
      expect((await call(h, path, { method: "POST", raw: "[1]" })).status).toBe(400);
      expect((await call(h, path, { method: "POST", raw: "null" })).status).toBe(400);
      const big = await call(h, path, { method: "POST", raw: JSON.stringify({ kind: "goal", text: "a".repeat(17_000) }) });
      expect(big.status).toBe(413);
      expect(big.json.error).toBeTruthy();
    }
    expect(existsSync(inboxDir(h.stateDir))).toBe(false);
  });

  it("rejects an oversized body without a content-length too", async () => {
    const h = await start();
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: h.port, path: "/api/compose", method: "POST", headers: { authorization: `Bearer ${h.key()}`, "transfer-encoding": "chunked" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.once("error", reject);
      req.write("a".repeat(10_000));
      req.write("a".repeat(10_000));
      req.end();
    });
    expect(status).toBe(413);
  });

  it("leaves no temp files in the inbox", async () => {
    const h = await start();
    await call(h, "/api/topup", { method: "POST", body: { tokens: 1 } });
    expect(readdirSync(inboxDir(h.stateDir)).filter((f) => !f.endsWith(".json"))).toEqual([]);
  });
});

interface Stream {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  /** Parsed `ledger` events. */
  events: { id: number; data: { at: string; kind: string; detail: string } }[];
  close(): void;
}

function openStream(h: Harness, options: { headers?: Record<string, string>; query?: string } = {}): Stream {
  const stream: Stream = { status: 0, headers: {}, text: "", events: [], close: () => req.destroy() };
  const headers = { authorization: `Bearer ${h.key()}`, ...options.headers };
  const req = httpGet({ host: "127.0.0.1", port: h.port, path: `/api/events${options.query ?? ""}`, headers: options.query ? options.headers : headers }, (res: IncomingMessage) => {
    stream.status = res.statusCode ?? 0;
    stream.headers = res.headers;
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      stream.text += chunk;
      stream.events = stream.text
        .split("\n\n")
        .filter((block) => block.includes("event: ledger"))
        .map((block) => ({
          id: Number(/^id: (\d+)$/m.exec(block)?.[1]),
          data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null"),
        }));
    });
  });
  req.on("error", () => {});
  cleanups.push(() => {
    req.destroy();
  });
  return stream;
}

describe("GET /api/events", () => {
  it("sends retry, the last 20 events, then new events as they are appended", async () => {
    const h = await start();
    const ledger = h.ledger();
    ledger.createNight({ id: "n1", startedAt: "2026-12-18T00:00:00.000Z", budgetTokens: 10, tasks: [] });
    for (let i = 0; i < 25; i++) ledger.event("n1", "e", String(i));
    const stream = openStream(h);
    await until(() => stream.events.length === 20);
    expect(stream.status).toBe(200);
    expect(stream.headers["content-type"]).toBe("text/event-stream");
    expect(stream.text.startsWith("retry: 3000\n\n")).toBe(true);
    expect(stream.events.map((e) => e.data.detail)).toEqual(Array.from({ length: 20 }, (_, i) => String(i + 5)));
    expect(stream.events[0]!.data).toEqual({ at: expect.any(String), kind: "e", detail: "5" });
    ledger.event("n1", "later", "fresh");
    await until(() => stream.events.length === 21);
    expect(stream.events[20]!.data).toMatchObject({ kind: "later", detail: "fresh" });
    expect(stream.events[20]!.id).toBeGreaterThan(stream.events[19]!.id);
    stream.close();
  });

  it("resumes after Last-Event-ID", async () => {
    const h = await start();
    const ledger = h.ledger();
    ledger.createNight({ id: "n1", startedAt: "2026-12-18T00:00:00.000Z", budgetTokens: 10, tasks: [] });
    for (let i = 0; i < 5; i++) ledger.event("n1", "e", String(i));
    const first = openStream(h);
    await until(() => first.events.length === 5);
    const resumeFrom = first.events[1]!.id;
    first.close();
    const second = openStream(h, { headers: { "last-event-id": String(resumeFrom) } });
    await until(() => second.events.length === 3);
    expect(second.events.map((e) => e.data.detail)).toEqual(["2", "3", "4"]);
    second.close();
  });

  it("works before the ledger exists and starts sending when it appears", async () => {
    const h = await start();
    const stream = openStream(h);
    await until(() => stream.status === 200);
    expect(stream.events).toEqual([]);
    const ledger = h.ledger();
    ledger.createNight({ id: "n1", startedAt: "2026-12-18T00:00:00.000Z", budgetTokens: 10, tasks: [] });
    ledger.event("n1", "hello", "world");
    await until(() => stream.events.length === 1);
    stream.close();
  });

  it("ignores an invalid Last-Event-ID", async () => {
    const h = await start();
    const ledger = h.ledger();
    ledger.createNight({ id: "n1", startedAt: "2026-12-18T00:00:00.000Z", budgetTokens: 10, tasks: [] });
    ledger.event("n1", "e", "1");
    const stream = openStream(h, { headers: { "last-event-id": "abc" } });
    await until(() => stream.events.length === 1);
    stream.close();
  });

  it("sends a ping comment every 15 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const h = await start({ pollMs: 100_000 });
      const stream = openStream(h);
      await until(() => stream.status === 200);
      expect(stream.text).not.toContain(": ping");
      vi.advanceTimersByTime(15_000);
      await until(() => stream.text.includes(": ping"));
      stream.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears its timers when the client disconnects, and when the server closes", async () => {
    const h = await start();
    const stream = openStream(h);
    await until(() => stream.status === 200);
    const clear = vi.spyOn(globalThis, "clearInterval");
    stream.close();
    await until(() => clear.mock.calls.length >= 2);
    clear.mockRestore();

    const again = openStream(h);
    await until(() => again.status === 200);
    await h.server.close();
    expect(again.text.startsWith("retry: 3000")).toBe(true);
  });
});

describe("static files", () => {
  it("serves index.html at / with CSP, and every content type", async () => {
    const h = await start();
    const index = await call(h, "/", { key: null });
    expect(index.status).toBe(200);
    expect(index.text).toBe("<h1>hi</h1>");
    expect(index.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(index.headers.get("cache-control")).toBe("no-cache");
    expect(index.headers.get("content-security-policy")).toBe("default-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self' data:");
    expect(index.headers.get("x-content-type-options")).toBe("nosniff");
    expect(index.headers.get("referrer-policy")).toBe("no-referrer");
    const types: [string, string][] = [
      ["/index.html", "text/html"],
      ["/app.js", "text/javascript"],
      ["/style.css", "text/css"],
      ["/sub/data.json", "application/json"],
      ["/icon.svg", "image/svg+xml"],
      ["/icon.png", "image/png"],
      ["/app.webmanifest", "application/manifest+json"],
      ["/blob.bin", "application/octet-stream"],
    ];
    for (const [path, type] of types) {
      const res = await call(h, path, { key: null });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain(type);
      expect(res.headers.get("cache-control")).toBe("no-cache");
      if (!type.includes("html")) expect(res.headers.get("content-security-policy")).toBeNull();
    }
  });

  it("serves the real phone app from packages/phone/public", async () => {
    const h = await start({ publicDir: join(import.meta.dirname, "..", "..", "phone", "public") });
    const files: [string, string, string][] = [
      ["/", "text/html; charset=utf-8", "<main>"],
      ["/app.js", "text/javascript; charset=utf-8", "createApp"],
      ["/styles.css", "text/css; charset=utf-8", "prefers-color-scheme"],
      ["/manifest.webmanifest", "application/manifest+json; charset=utf-8", "Moonlighter"],
      ["/sw.js", "text/javascript; charset=utf-8", "addEventListener"],
      ["/icon.svg", "image/svg+xml", "<svg"],
    ];
    for (const [path, type, text] of files) {
      const res = await call(h, path, { key: null });
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type"), path).toBe(type);
      expect(res.text, path).toContain(text);
    }
    expect((await call(h, "/", { key: null })).headers.get("content-security-policy")).toContain("style-src 'self'");
  });

  it("answers 404 for a missing file, a directory and a missing public dir", async () => {
    const h = await start();
    for (const path of ["/nope.js", "/sub", "/sub/"]) {
      const res = await call(h, path, { key: null });
      expect(res.status).toBe(404);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
    const missing = await start({ publicDir: join(root, "does-not-exist") });
    const res = await call(missing, "/", { key: null });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/plain");
  });

  it("does not serve files outside the public dir", async () => {
    const h = await start();
    const attempts = [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/%2e%2e%2fsecret.txt",
      "/..%2fsecret.txt",
      "/..%5csecret.txt",
      "/sub/../../secret.txt",
      "/%252e%252e/secret.txt",
      "/%00",
      "/%zz",
      "/..",
    ];
    for (const path of attempts) {
      const res = await rawGet(h, path);
      expect(res.status, path).toBe(404);
      expect(res.text, path).not.toContain("SECRET");
    }
  });

  it("does not serve a sibling directory whose name starts with the public dir's name", async () => {
    const h = await start();
    mkdirSync(`${h.publicDir}-evil`);
    writeFileSync(join(`${h.publicDir}-evil`, "x.txt"), "SECRET");
    expect((await rawGet(h, "/..%2fpublic-evil%2fx.txt")).status).toBe(404);
  });

  it("serves the default phone folder without throwing when it is absent or present", async () => {
    const dir = join(root, "default-public-state");
    mkdirSync(dir, { recursive: true });
    const server = createServer({ stateDir: dir, ledgerPath: join(dir, "ledger.db"), host: "127.0.0.1", port: 0 });
    const { port } = await server.listen();
    cleanups.push(() => server.close());
    const res = await fetch(`http://127.0.0.1:${port}/definitely-not-there.js`);
    expect(res.status).toBe(404);
  });
});
