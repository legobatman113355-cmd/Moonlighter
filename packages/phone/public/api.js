// Small client for the Moonlighter API. Everything it needs is injected, so it can be tested.

const KEY = "moonlighter.key";
const NAME = "moonlighter.name";

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export function createClient({ fetch, storage, EventSource, base = "" }) {
  const unpairedListeners = [];

  const getKey = () => storage.getItem(KEY);
  const clearKey = () => storage.removeItem(KEY);

  function notifyUnpaired() {
    clearKey();
    for (const listener of unpairedListeners) listener();
  }

  async function request(path, { method = "GET", body, auth = true } = {}) {
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (auth) {
      const key = getKey();
      if (!key) {
        notifyUnpaired();
        throw new ApiError(401, "This phone is not paired.");
      }
      headers.authorization = `Bearer ${key}`;
    }
    let response;
    try {
      response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new ApiError(0, "Cannot reach the server.");
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      // Not JSON.
    }
    if (response.status === 401 && auth) {
      notifyUnpaired();
      throw new ApiError(401, "This phone is no longer paired.");
    }
    if (!response.ok) {
      const message = typeof data?.error === "string" ? data.error : `The server answered ${response.status}.`;
      throw new ApiError(response.status, message);
    }
    return data;
  }

  return {
    hasKey: () => Boolean(getKey()),
    clearKey,
    deviceName: () => storage.getItem(NAME) ?? "",
    /** Called when the server rejects the stored key (or there is none). */
    onUnpaired(listener) {
      unpairedListeners.push(listener);
    },
    async pair(token, name) {
      const data = await request("/api/pair", { method: "POST", body: { token, name }, auth: false });
      if (typeof data?.deviceKey !== "string" || !data.deviceKey) throw new ApiError(500, "The server sent no device key.");
      storage.setItem(KEY, data.deviceKey);
      storage.setItem(NAME, name);
    },
    get: (path) => request(path),
    post: (path, body) => request(path, { method: "POST", body: body ?? {} }),
    /** Opens the event stream. onState gets "connecting", "live" or "offline". Returns a function that closes it. */
    stream(onEvent, onState) {
      const key = getKey();
      if (!key) {
        notifyUnpaired();
        return () => {};
      }
      onState("connecting");
      const source = new EventSource(`${base}/api/events?key=${encodeURIComponent(key)}`);
      let closed = false;
      source.onopen = () => onState("live");
      source.addEventListener("ledger", (message) => {
        try {
          onEvent(JSON.parse(message.data));
        } catch {
          // A garbled event is skipped.
        }
      });
      source.onerror = () => {
        if (closed) return;
        onState("offline");
        // EventSource retries by itself unless the server refused the stream (readyState 2, CLOSED).
        if (source.readyState === 2) {
          source.close();
          // Find out whether the key was revoked: a 401 here clears it and reports unpaired.
          request("/api/needs").catch(() => {});
        }
      };
      return () => {
        closed = true;
        source.close();
      };
    },
  };
}
