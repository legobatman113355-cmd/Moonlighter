import { afterEach, describe, expect, it, vi } from "vitest";

const path = "../public/supabase.js";
const S: any = await import(/* @vite-ignore */ path);

const URL_BASE = "https://proj.supabase.co";
const ANON = "anon-key-123";
const PASSWORD = "hunter2-secret";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

const reply = (status: number, body: unknown = "") => ({
  status,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});
const tokens = (access: string, refresh: string, expires = 3600) => reply(200, { access_token: access, refresh_token: refresh, expires_in: expires, user: { email: "me@example.com" } });

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

function setup(handler: (call: Call) => any, extra: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const clock = { t: 1_000_000 };
  const storage = memoryStorage();
  const onSignedOut = vi.fn();
  const fetch = vi.fn(async (url: string, init: any) => {
    const call: Call = { url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const result = handler(call);
    if (result instanceof Error) throw result;
    return result;
  });
  const api = S.createSupabase({ url: `${URL_BASE}//`, anonKey: ANON, fetch, now: () => clock.t, storage, onSignedOut, ...extra });
  return { api, calls, clock, storage, onSignedOut, fetch };
}

const isAuth = (c: Call, grant: string) => c.url === `${URL_BASE}/auth/v1/token?grant_type=${grant}`;

afterEach(() => {
  vi.useRealTimers();
});

describe("sign-in", () => {
  it("signs in with the password grant and stores only the tokens", async () => {
    const { api, calls, storage } = setup(() => tokens("A1", "R1"));
    await api.signIn("me@example.com", PASSWORD);
    expect(calls[0]!.url).toBe(`${URL_BASE}/auth/v1/token?grant_type=password`);
    expect(calls[0]!.headers.apikey).toBe(ANON);
    expect(calls[0]!.body).toEqual({ email: "me@example.com", password: PASSWORD });
    expect(api.isSignedIn()).toBe(true);
    expect(api.email()).toBe("me@example.com");
    const saved = storage.map.get(S.SESSION_KEY)!;
    expect(JSON.parse(saved)).toMatchObject({ accessToken: "A1", refreshToken: "R1", email: "me@example.com" });
    expect(saved).not.toContain(PASSWORD);
  });

  it("explains a refusal, a server fault, a network failure and a strange answer without secrets", async () => {
    const messages: string[] = [];
    for (const answer of [reply(400, { error: "invalid_grant" }), reply(500), new Error(`boom ${PASSWORD} ${ANON}`), reply(200, { hello: 1 }), reply(200, "not json")]) {
      const { api } = setup(() => answer);
      const error: any = await api.signIn("me@example.com", PASSWORD).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(S.ApiError);
      messages.push(error.message);
      expect(api.isSignedIn()).toBe(false);
    }
    expect(messages).toEqual([
      "Wrong email or password",
      "Sign-in failed (HTTP 500)",
      "Can't reach the server",
      "The server's sign-in answer was not understood",
      "The server's sign-in answer was not understood",
    ]);
    for (const message of messages) {
      expect(message).not.toContain(PASSWORD);
      expect(message).not.toContain(ANON);
    }
  });

  it("falls back to the typed email and a one-hour expiry", async () => {
    const { api, storage } = setup(() => reply(200, { access_token: "A", refresh_token: "R" }));
    await api.signIn("typed@example.com", PASSWORD);
    expect(api.email()).toBe("typed@example.com");
    expect(JSON.parse(storage.map.get(S.SESSION_KEY)!).expiresAt).toBe(1_000_000 + 3_600_000);
  });

  it("restores a saved session and ignores a broken one", () => {
    const good = JSON.stringify({ accessToken: "a", refreshToken: "r", expiresAt: 5, email: "me@example.com" });
    for (const [saved, expected] of [[good, true], ["{not json", false], [JSON.stringify({ accessToken: 1 }), false]] as const) {
      const storage = memoryStorage({ [S.SESSION_KEY]: saved });
      const api = S.createSupabase({ url: URL_BASE, anonKey: ANON, fetch: vi.fn(), storage });
      expect(api.isSignedIn()).toBe(expected);
    }
  });

  it("signs out, clears storage and tells the app once", async () => {
    const { api, storage, onSignedOut } = setup(() => tokens("A", "R"));
    await api.signIn("me@example.com", PASSWORD);
    api.signOut();
    api.signOut();
    expect(storage.map.has(S.SESSION_KEY)).toBe(false);
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    expect(api.email()).toBe("");
  });

  it("keeps working when storage refuses writes", async () => {
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("full");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    const api = S.createSupabase({ url: URL_BASE, anonKey: ANON, storage, fetch: async () => tokens("A", "R") });
    await api.signIn("me@example.com", PASSWORD);
    expect(api.isSignedIn()).toBe(true);
    api.signOut();
    expect(api.isSignedIn()).toBe(false);
  });
});

describe("requests", () => {
  const signedIn = async (handler: (call: Call) => any) => {
    const ctx = setup((call) => (isAuth(call, "password") ? tokens("A1", "R1", 3600) : handler(call)));
    await ctx.api.signIn("me@example.com", PASSWORD);
    ctx.calls.length = 0;
    return ctx;
  };

  it("sends the bearer token, the API key, the query and the body", async () => {
    const { api, calls } = await signedIn(() => reply(200, [{ id: "1" }]));
    expect(await api.select("sessions", { order: "started_at.desc", limit: "5" })).toEqual([{ id: "1" }]);
    expect(calls[0]).toMatchObject({ method: "GET", url: `${URL_BASE}/rest/v1/sessions?order=started_at.desc&limit=5` });
    expect(calls[0]!.headers).toMatchObject({ authorization: "Bearer A1", apikey: ANON });
    await api.insert("commands", { type: "stop" });
    expect(calls[1]).toMatchObject({ method: "POST", body: { type: "stop" } });
    expect(calls[1]!.headers.prefer).toBe("return=minimal");
    await api.insert("commands", { type: "stop" }, { returning: true });
    expect(calls[2]!.headers.prefer).toBe("return=representation");
    await api.update("sessions", { id: "eq.1" }, { title: "T" });
    expect(calls[3]).toMatchObject({ method: "PATCH", url: `${URL_BASE}/rest/v1/sessions?id=eq.1`, body: { title: "T" } });
  });

  it("returns an empty list for an empty or non-list answer", async () => {
    const { api } = await signedIn(() => reply(200, ""));
    expect(await api.select("sessions")).toEqual([]);
    const other = await signedIn(() => reply(200, { not: "a list" }));
    expect(await other.api.select("sessions")).toEqual([]);
  });

  it("raises an error with the status for a failed call and 0 when nothing answers", async () => {
    const failing = await signedIn(() => reply(503));
    const error: any = await failing.api.select("sessions").catch((e: unknown) => e);
    expect(error.status).toBe(503);
    expect(error.message).toBe("Request failed (HTTP 503)");
    const offline = await signedIn(() => new Error("offline"));
    const down: any = await offline.api.select("sessions").catch((e: unknown) => e);
    expect(down.status).toBe(0);
    expect(down.message).toBe("Can't reach the server");
  });

  it("refuses to call before sign-in", async () => {
    const { api, fetch } = setup(() => reply(200, []));
    const error: any = await api.select("sessions").catch((e: unknown) => e);
    expect(error.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refreshes one minute before the token expires", async () => {
    const ctx = await signedIn((call) => (isAuth(call, "refresh_token") ? tokens("A2", "R2") : reply(200, [])));
    ctx.clock.t += 3_600_000 - 61_000;
    await ctx.api.select("sessions");
    expect(ctx.calls.map((c) => c.url)).toEqual([`${URL_BASE}/rest/v1/sessions`]);
    expect(ctx.calls[0]!.headers.authorization).toBe("Bearer A1");
    ctx.clock.t += 2000;
    await ctx.api.select("sessions");
    expect(isAuth(ctx.calls[1]!, "refresh_token")).toBe(true);
    expect(ctx.calls[1]!.body).toEqual({ refresh_token: "R1" });
    expect(ctx.calls[2]!.headers.authorization).toBe("Bearer A2");
    expect(ctx.api.email()).toBe("me@example.com");
  });

  it("shares one refresh between simultaneous calls", async () => {
    const ctx = await signedIn((call) => (isAuth(call, "refresh_token") ? tokens("A2", "R2") : reply(200, [])));
    ctx.clock.t += 3_600_000;
    await Promise.all([ctx.api.select("sessions"), ctx.api.select("events")]);
    expect(ctx.calls.filter((c) => isAuth(c, "refresh_token"))).toHaveLength(1);
  });

  it("on a 401 refreshes once and retries", async () => {
    let first = true;
    const ctx = await signedIn((call) => {
      if (isAuth(call, "refresh_token")) return tokens("A2", "R2");
      if (first) {
        first = false;
        return reply(401);
      }
      return reply(200, [{ id: "ok" }]);
    });
    expect(await ctx.api.select("sessions")).toEqual([{ id: "ok" }]);
    expect(ctx.calls.map((c) => c.headers.authorization ?? "auth")).toEqual(["Bearer A1", "auth", "Bearer A2"]);
    expect(ctx.onSignedOut).not.toHaveBeenCalled();
  });

  it("on a second 401 signs out", async () => {
    const ctx = await signedIn((call) => (isAuth(call, "refresh_token") ? tokens("A2", "R2") : reply(401)));
    const error: any = await ctx.api.select("sessions").catch((e: unknown) => e);
    expect(error.status).toBe(401);
    expect(ctx.api.isSignedIn()).toBe(false);
    expect(ctx.onSignedOut).toHaveBeenCalledTimes(1);
    expect(ctx.storage.map.has(S.SESSION_KEY)).toBe(false);
  });

  it("signs out when the refresh token is refused", async () => {
    const ctx = await signedIn((call) => (isAuth(call, "refresh_token") ? reply(400, { error: "bad" }) : reply(401)));
    const error: any = await ctx.api.select("sessions").catch((e: unknown) => e);
    expect(error.message).toBe("Your session expired");
    expect(ctx.api.isSignedIn()).toBe(false);
    expect(ctx.onSignedOut).toHaveBeenCalled();
  });

  it("keeps the session when a refresh fails only because the network is down or the server errs", async () => {
    for (const answer of [new Error("offline"), reply(502)]) {
      const ctx = await signedIn((call) => (isAuth(call, "refresh_token") ? answer : reply(200, [])));
      ctx.clock.t += 3_600_000;
      const error: any = await ctx.api.select("sessions").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(S.ApiError);
      expect(ctx.api.isSignedIn()).toBe(true);
      expect(error.message).not.toContain("R1");
    }
  });

  it("a refresh with no session fails cleanly and can be retried", async () => {
    const { api } = setup(() => reply(200, []));
    const error: any = await api.refresh().catch((e: unknown) => e);
    expect(error.status).toBe(401);
    const again: any = await api.refresh().catch((e: unknown) => e);
    expect(again.status).toBe(401);
  });
});

describe("poller", () => {
  it("runs now, then after each delay, and keeps going after a failure", async () => {
    vi.useFakeTimers();
    let n = 0;
    const onOk = vi.fn();
    const onFail = vi.fn();
    const poller = S.createPoller({
      run: async () => {
        n++;
        if (n === 2) throw new Error("fail");
      },
      delay: () => 1000,
      onOk,
      onFail,
    });
    poller.start();
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(n).toBe(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(n).toBe(3);
    expect(onOk).toHaveBeenCalledTimes(2);
    expect(onFail).toHaveBeenCalledTimes(1);
    poller.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(n).toBe(3);
    expect(poller.isActive()).toBe(false);
  });

  it("kick runs at once, but not while a run is in progress or when stopped", async () => {
    vi.useFakeTimers();
    let n = 0;
    let release = () => {};
    const poller = S.createPoller({
      run: () => {
        n++;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      delay: () => 10_000,
    });
    poller.kick();
    expect(n).toBe(0);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    poller.kick();
    expect(n).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    poller.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(n).toBe(2);
    release();
    poller.stop();
  });
});
