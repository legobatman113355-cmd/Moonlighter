import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { forecast, overrunFactor } from "@moonlighter/budget";
import type { Outcome } from "@moonlighter/agents";
import { MAX_INSTRUCTION_CHARS, Ledger, daemonRunning, postToInbox, writeStopRequest } from "@moonlighter/daemon";
import { addDevice, consumePairingToken, createRateLimiter, sameSecret, verifyDeviceKey } from "./pairing.ts";

export interface ServerOptions {
  stateDir: string;
  ledgerPath: string;
  host: string;
  port: number;
  /** The phone app. Default: packages/phone/public. */
  publicDir?: string;
  /** The clock, in milliseconds. For tests. */
  now?: () => number;
  /** How often the event stream looks for new ledger events. Default 1 second. */
  pollMs?: number;
}

export interface PhoneServer {
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 16 * 1024;
const MAX_TOPUP_TOKENS = 10_000_000;
const PING_MS = 15_000;
const PAIR_ERROR = "pairing token is wrong, expired or already used";
const HTML_CSP = "default-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self' data:";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type TaskStatus = "done" | "needs_you" | "failed" | "running" | "waiting";

const defaultPublicDir = resolve(import.meta.dirname, "..", "..", "phone", "public");

function notFound(res: ServerResponse): void {
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-cache" });
  res.end("Not found");
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

/** Reads a JSON object body of at most 16 KB. */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "request body is too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "request body is too large");
    chunks.push(chunk as Buffer);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "request body is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HttpError(400, "request body must be a JSON object");
  return value as Record<string, unknown>;
}

/** True when the text holds a control character other than a newline. */
function hasControlChars(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code !== 10 && (code < 32 || code === 127)) return true;
  }
  return false;
}

function bearerKey(req: IncomingMessage, url: URL): string | null {
  const header = req.headers.authorization;
  const match = typeof header === "string" ? /^Bearer (\S+)$/i.exec(header) : null;
  if (match?.[1]) return match[1];
  // EventSource cannot set headers, so the event stream alone accepts the key in the query.
  if (url.pathname === "/api/events") return url.searchParams.get("key") || null;
  return null;
}

export function createServer(options: ServerOptions): PhoneServer {
  const now = options.now ?? Date.now;
  const publicDir = resolve(options.publicDir ?? defaultPublicDir);
  const limiter = createRateLimiter(now);
  const streams = new Set<ServerResponse>();
  let ledger: Ledger | null = null;

  /** The read-only ledger, opened on first use: the first night may not have created it yet. */
  function openLedger(): Ledger | null {
    if (ledger) return ledger;
    if (!existsSync(options.ledgerPath)) return null;
    try {
      ledger = new Ledger(options.ledgerPath, { readonly: true });
    } catch {
      ledger = null;
    }
    return ledger;
  }

  /** Runs a query; a ledger that is missing or half-created answers null, and is opened again next time. */
  function query<T>(work: (ledger: Ledger) => T): T | null {
    const open = openLedger();
    if (!open) return null;
    try {
      return work(open);
    } catch {
      try {
        open.close();
      } catch {
        // Already closed.
      }
      ledger = null;
      return null;
    }
  }

  function tonight() {
    const running = daemonRunning(options.stateDir);
    const empty = { night: null, running, current: null, tasks: [], events: [] };
    return (
      query((l) => {
        const latest = l.latestNight();
        if (!latest) return empty;
        const report = l.report(latest, latest.status);
        const byId = new Map(report.tasks.map((t) => [t.task.id, t]));
        const dropped = new Set(report.dropped.map((t) => t.id));
        const live = latest.status === "running";
        let current: { taskId: string; title: string; step: string } | null = null;
        const events = l.events(latest.id);
        const tasks = latest.tasks.map((task) => {
          const entry = byId.get(task.id);
          let status: TaskStatus = "waiting";
          if (dropped.has(task.id)) status = "needs_you";
          else if (entry) status = taskStatus(entry.outcome, live);
          if (entry && !entry.outcome && live && !current) {
            const started = events.filter((e) => e.kind === "step.start" && e.detail.startsWith(`${task.id} `)).at(-1);
            const step = started ? started.detail.slice(task.id.length + 1) : (l.completedSteps(latest.id, task.id).at(-1) ?? "");
            current = { taskId: task.id, title: task.title, step };
          }
          return { id: task.id, title: task.title, status, tokens: entry?.tokens ?? 0 };
        });
        return {
          night: { id: latest.id, status: latest.status, startedAt: latest.startedAt, budgetTokens: report.budgetTokens },
          running,
          current,
          tasks,
          events: events.slice(-50).map(({ at, kind, detail }) => ({ at, kind, detail })),
        };
      }) ?? empty
    );
  }

  function budget() {
    const empty = {
      budgetTokens: 0,
      spentTokens: 0,
      toppedUpTokens: 0,
      remainingTokens: 0,
      estimated: false,
      tasks: [],
      forecast: { fits: [], dropped: [], topUpNeeded: 0 },
    };
    return (
      query((l) => {
        const latest = l.latestNight();
        if (!latest) return empty;
        const total = l.budget(latest.id);
        const spent = l.spent(latest.id);
        const remaining = Math.max(0, total - spent.tokens);
        const finished = latest.tasks.filter((t) => l.step(latest.id, t.id, "record") !== undefined);
        const open = latest.tasks.filter((t) => !finished.includes(t));
        const factor = overrunFactor(finished.map((t) => ({ estimated: t.estimatedTokens, actual: l.spent(latest.id, t.id).tokens })));
        const scaled = open.map((t) => ({ ...t, estimatedTokens: Math.ceil(t.estimatedTokens * factor) }));
        const plan = forecast(scaled, remaining);
        return {
          budgetTokens: total,
          spentTokens: spent.tokens,
          toppedUpTokens: total - latest.budgetTokens,
          remainingTokens: remaining,
          estimated: spent.estimated,
          tasks: latest.tasks.map((t) => ({
            id: t.id,
            title: t.title,
            estimatedTokens: t.estimatedTokens,
            actualTokens: finished.includes(t) || l.completedSteps(latest.id, t.id).length > 0 ? l.spent(latest.id, t.id).tokens : null,
          })),
          forecast: { fits: plan.fits.map((t) => t.id), dropped: plan.dropped.map((t) => t.id), topUpNeeded: plan.topUpNeeded },
        };
      }) ?? empty
    );
  }

  function needs() {
    const items: unknown[] = [];
    query((l) => {
      const latest = l.latestNight();
      if (!latest) return;
      const report = l.report(latest, latest.status);
      for (const { task, outcome } of report.tasks) {
        if (outcome?.status !== "needs_you") continue;
        items.push({ id: task.id, kind: "needs_you", title: task.title, detail: outcome.reason, actions: [] });
      }
      for (const task of report.dropped) {
        items.push({ id: task.id, kind: "dropped", title: task.title, detail: "Not started: it did not fit in the token budget.", actions: [] });
      }
      const topup = pendingTopup(l.events(latest.id));
      if (topup) {
        items.push({
          id: "topup",
          kind: "topup",
          title: "More tokens needed",
          detail: `${topup.needed.toLocaleString("en-US")} more tokens would finish ${topup.tasks} waiting task(s). Approve a top-up of that size to let them run.`,
          actions: [{ label: `Approve ${topup.needed.toLocaleString("en-US")} tokens`, endpoint: "/api/topup", body: { tokens: topup.needed } }],
        });
      }
    });
    return { items };
  }

  /** Sends ledger events newer than `last` and returns the id of the newest one sent. */
  function drain(res: ServerResponse, last: number): number {
    for (;;) {
      const rows = query((l) => l.eventsAfter(last)) ?? [];
      for (const row of rows) {
        res.write(`id: ${row.id}\nevent: ledger\ndata: ${JSON.stringify({ at: row.at, kind: row.kind, detail: row.detail })}\n\n`);
        last = row.id;
      }
      if (rows.length < 200) return last;
    }
  }

  function stream(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 3000\n\n");
    const header = req.headers["last-event-id"];
    const resumeFrom = Number.parseInt(typeof header === "string" ? header : "", 10);
    let last = 0;
    if (Number.isInteger(resumeFrom) && resumeFrom >= 0) {
      last = drain(res, resumeFrom);
    } else {
      for (const row of query((l) => l.recentEvents(20)) ?? []) {
        res.write(`id: ${row.id}\nevent: ledger\ndata: ${JSON.stringify({ at: row.at, kind: row.kind, detail: row.detail })}\n\n`);
        last = row.id;
      }
    }
    const poll = setInterval(() => {
      last = drain(res, last);
    }, options.pollMs ?? 1000);
    const ping = setInterval(() => res.write(": ping\n\n"), PING_MS);
    streams.add(res);
    const cleanup = () => {
      clearInterval(poll);
      clearInterval(ping);
      streams.delete(res);
    };
    res.once("close", cleanup);
    req.once("close", cleanup);
  }

  async function pair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const wait = limiter.blockedFor();
    if (wait > 0) return sendJson(res, 429, { error: "too many pairing attempts; try again later" }, { "retry-after": String(wait) });
    const body = await readJsonBody(req);
    const token = typeof body.token === "string" ? body.token : "";
    if (!token || !consumePairingToken(options.stateDir, token, now())) {
      limiter.recordFailure();
      return sendJson(res, 401, { error: PAIR_ERROR });
    }
    sendJson(res, 200, { deviceKey: addDevice(options.stateDir, body.name, now()) });
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const key = bearerKey(req, url);
    if (!key || !verifyDeviceKey(options.stateDir, key)) return sendJson(res, 401, { error: "missing or wrong device key" });
    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case "GET /api/tonight":
        return sendJson(res, 200, tonight());
      case "GET /api/budget":
        return sendJson(res, 200, budget());
      case "GET /api/needs":
        return sendJson(res, 200, needs());
      case "GET /api/events":
        return stream(req, res);
      case "POST /api/topup": {
        const { tokens } = await readJsonBody(req);
        if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < 1 || tokens > MAX_TOPUP_TOKENS) {
          throw new HttpError(400, `tokens must be a whole number from 1 to ${MAX_TOPUP_TOKENS}`);
        }
        postToInbox(options.stateDir, { type: "topup", tokens, at: new Date(now()).toISOString() });
        return sendJson(res, 200, { ok: true });
      }
      case "POST /api/stop":
        writeStopRequest(options.stateDir);
        return sendJson(res, 200, { ok: true, running: daemonRunning(options.stateDir) });
      case "POST /api/compose": {
        const body = await readJsonBody(req);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (body.kind !== "instruction" && body.kind !== "goal") throw new HttpError(400, 'kind must be "instruction" or "goal"');
        if (text.length < 1 || text.length > MAX_INSTRUCTION_CHARS) throw new HttpError(400, `text must be 1 to ${MAX_INSTRUCTION_CHARS} characters`);
        if (hasControlChars(text)) throw new HttpError(400, "text must not contain control characters");
        postToInbox(options.stateDir, { type: "instruction", kind: body.kind, text, at: new Date(now()).toISOString() });
        return sendJson(res, 200, { ok: true });
      }
      default:
        return sendJson(res, 404, { error: "not found" });
    }
  }

  async function serveStatic(res: ServerResponse, pathname: string): Promise<void> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return notFound(res);
    }
    const target = resolve(publicDir, `.${decoded === "/" ? "/index.html" : decoded}`);
    if (decoded.includes("\0") || !target.startsWith(publicDir + sep)) return notFound(res);
    try {
      if (!(await stat(target)).isFile()) return notFound(res);
      const data = await readFile(target);
      const type = CONTENT_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, {
        "content-type": type,
        "cache-control": "no-cache",
        "content-length": data.length,
        ...(type.startsWith("text/html") ? { "content-security-policy": HTML_CSP } : {}),
      });
      res.end(data);
    } catch {
      notFound(res);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    // The URL parser would turn "/.." into "/"; refuse such a request instead of answering for another path.
    if (/(^|[/\\])\.\.([/\\?#]|$)/.test(req.url ?? "")) return notFound(res);
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/health") return sendJson(res, 200, { ok: true });
      if (req.method === "POST" && url.pathname === "/api/pair") return await pair(req, res);
      if (url.pathname.startsWith("/api/")) return await api(req, res, url);
      if (req.method === "GET") return await serveStatic(res, url.pathname);
      sendJson(res, 404, { error: "not found" });
    } catch (error) {
      if (res.headersSent) return void res.end();
      if (error instanceof HttpError) {
        // The rest of an oversized body is not worth reading.
        return sendJson(res, error.status, { error: error.message }, error.status === 413 ? { connection: "close" } : {});
      }
      sendJson(res, 500, { error: "internal error" });
    }
  }

  const http: Server = createHttpServer((req, res) => {
    void handle(req, res);
  });

  return {
    listen() {
      return new Promise((resolveListen, reject) => {
        http.once("error", reject);
        http.listen(options.port, options.host, () => {
          http.off("error", reject);
          const address = http.address() as AddressInfo;
          resolveListen({ host: options.host, port: address.port });
        });
      });
    },
    close() {
      return new Promise((resolveClose) => {
        for (const res of streams) res.end();
        streams.clear();
        const finish = () => {
          try {
            ledger?.close();
          } catch {
            // Already closed.
          }
          ledger = null;
          resolveClose();
        };
        if (!http.listening) return finish();
        http.close(() => finish());
        http.closeAllConnections();
      });
    },
  };
}

function taskStatus(outcome: Outcome | null, live: boolean): TaskStatus {
  if (!outcome) return live ? "running" : "failed";
  if (outcome.status === "done") return outcome.gate.status === "failed" || outcome.gate.status === "timed_out" ? "needs_you" : "done";
  if (outcome.status === "needs_you") return "needs_you";
  return "failed";
}

/** The last top-up request that no later `topup` or `topup-expired` event answered. */
function pendingTopup(events: { kind: string; detail: string }[]): { needed: number; tasks: number } | null {
  let pending: { needed: number; tasks: number } | null = null;
  for (const event of events) {
    if (event.kind === "topup" || event.kind === "topup-expired") pending = null;
    if (event.kind !== "topup-request") continue;
    try {
      const { needed, tasks } = JSON.parse(event.detail);
      if (Number.isInteger(needed) && needed > 0) pending = { needed, tasks: Array.isArray(tasks) ? tasks.length : 0 };
    } catch {
      // An unreadable request cannot be answered from here.
    }
  }
  return pending;
}
