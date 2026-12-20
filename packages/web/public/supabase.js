// Password sign-in, token refresh and REST calls to Supabase with fetch, plus a small poller.
// Tokens live in localStorage; the password is never stored, logged or put in an error.

export const SESSION_KEY = "moonlighter.session";
export const REFRESH_MARGIN_MS = 60_000;
const TIMEOUT_MS = 15_000;

/** A failed call. `status` is the HTTP status, or 0 when no answer arrived. The message holds no secrets. */
export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

function trimTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

function queryString(query) {
  const entries = Object.entries(query ?? {});
  return entries.length === 0 ? "" : `?${new URLSearchParams(entries).toString()}`;
}

function parseJson(text) {
  if (typeof text !== "string" || text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function validSession(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.accessToken === "string" &&
    typeof value.refreshToken === "string" &&
    Number.isFinite(value.expiresAt) &&
    typeof value.email === "string"
  );
}

export function createSupabase(options) {
  const base = trimTrailingSlashes(options.url);
  const anonKey = options.anonKey;
  const callFetch = (...args) => (options.fetch ?? globalThis.fetch)(...args);
  const now = options.now ?? Date.now;
  const storage = options.storage ?? globalThis.localStorage;
  const onSignedOut = options.onSignedOut ?? (() => {});
  let session = null;
  let refreshing = null;

  try {
    const saved = JSON.parse(storage.getItem(SESSION_KEY) ?? "null");
    if (validSession(saved)) session = saved;
  } catch {
    session = null;
  }

  function keep(next) {
    session = next;
    try {
      storage.setItem(SESSION_KEY, JSON.stringify(next));
    } catch {
      // Storage full or blocked: the session still works until the page closes.
    }
  }

  function signOut() {
    const was = session !== null;
    session = null;
    try {
      storage.removeItem(SESSION_KEY);
    } catch {
      // Nothing to clear.
    }
    if (was) onSignedOut();
  }

  async function send(method, url, headers, body) {
    let response;
    let text;
    try {
      response = await callFetch(url, {
        method,
        headers: { apikey: anonKey, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: typeof globalThis.AbortSignal?.timeout === "function" ? globalThis.AbortSignal.timeout(TIMEOUT_MS) : undefined,
      });
      text = await response.text();
    } catch {
      throw new ApiError(0, "Can't reach the server");
    }
    return { status: response.status, data: parseJson(text) };
  }

  async function authenticate(grant, body, fallbackEmail) {
    const { status, data } = await send("POST", `${base}/auth/v1/token?grant_type=${grant}`, {}, body);
    if (status < 200 || status >= 300) {
      const rejected = status >= 400 && status < 500;
      if (grant === "password") {
        throw new ApiError(status, rejected ? "Wrong email or password" : `Sign-in failed (HTTP ${status})`);
      }
      throw new ApiError(status, rejected ? "Your session expired" : `Token refresh failed (HTTP ${status})`);
    }
    if (typeof data?.access_token !== "string" || typeof data.refresh_token !== "string") {
      throw new ApiError(status, "The server's sign-in answer was not understood");
    }
    const seconds = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600;
    const email = typeof data.user?.email === "string" ? data.user.email : fallbackEmail;
    keep({ accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: now() + seconds * 1000, email });
  }

  async function signIn(email, password) {
    await authenticate("password", { email, password }, email);
  }

  /** One refresh at a time. A refresh token the server rejects ends the session. */
  function refresh() {
    refreshing ??= (async () => {
      try {
        const current = session;
        if (!current) throw new ApiError(401, "Signed out");
        await authenticate("refresh_token", { refresh_token: current.refreshToken }, current.email);
      } catch (error) {
        if (error.status >= 400 && error.status < 500 && session) signOut();
        throw error;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  async function token() {
    if (!session) throw new ApiError(401, "Signed out");
    if (now() >= session.expiresAt - REFRESH_MARGIN_MS) await refresh();
    return session.accessToken;
  }

  async function request(method, path, { query, body, prefer } = {}) {
    let retried = false;
    for (;;) {
      const bearer = await token();
      const headers = { authorization: `Bearer ${bearer}`, ...(prefer ? { prefer } : {}) };
      const { status, data } = await send(method, `${base}/rest/v1/${path}${queryString(query)}`, headers, body);
      if (status === 401) {
        if (retried) {
          signOut();
          throw new ApiError(401, "Your session ended. Sign in again");
        }
        retried = true;
        await refresh();
        continue;
      }
      if (status < 200 || status >= 300) throw new ApiError(status, `Request failed (HTTP ${status})`);
      return data;
    }
  }

  const rows = async (method, table, options2) => {
    const data = await request(method, table, options2);
    return Array.isArray(data) ? data : [];
  };

  return {
    isSignedIn: () => session !== null,
    email: () => session?.email ?? "",
    signIn,
    signOut,
    refresh,
    accessToken: token,
    request,
    select: (table, query) => rows("GET", table, { query }),
    insert: (table, row, { returning = false } = {}) =>
      rows("POST", table, { body: row, prefer: returning ? "return=representation" : "return=minimal" }),
    update: (table, filter, patch) => rows("PATCH", table, { query: filter, body: patch, prefer: "return=representation" }),
  };
}

/**
 * Runs `run` over and over: after each run it waits `delay()` milliseconds. `kick()` runs it now.
 * Failures go to `onFail`; they never stop the loop.
 */
export function createPoller({ run, delay, onOk = () => {}, onFail = () => {} }) {
  let timer = null;
  let active = false;
  let running = false;

  function schedule() {
    if (!active) return;
    clearTimeout(timer);
    timer = setTimeout(() => void cycle().catch(schedule), delay());
  }

  async function cycle() {
    if (!active || running) return;
    running = true;
    try {
      await run();
      onOk();
    } catch (error) {
      onFail(error);
    } finally {
      running = false;
    }
    schedule();
  }

  return {
    start() {
      if (active) return;
      active = true;
      void cycle().catch(schedule);
    },
    stop() {
      active = false;
      clearTimeout(timer);
      timer = null;
    },
    kick() {
      if (!active || running) return;
      clearTimeout(timer);
      void cycle().catch(schedule);
    },
    isActive: () => active,
  };
}
