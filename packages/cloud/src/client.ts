/** A failed call to the cloud. `status` is the HTTP status, or 0 when no response arrived. The message holds no secrets. */
export class CloudError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CloudError";
  }
}

export interface SupabaseClientOptions {
  url: string;
  anonKey: string;
  email: string;
  password: string;
  fetch?: typeof fetch;
  /** Milliseconds since the epoch. For tests. */
  now?: () => number;
}

export interface RequestOptions {
  query?: Record<string, string>;
  body?: unknown;
  prefer?: string;
}

export type Row = Record<string, any>;

const TIMEOUT_MS = 10_000;
/** Tokens are renewed this long before they expire. */
const REFRESH_MARGIN_MS = 60_000;

interface Session {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

/** A small PostgREST + GoTrue client: password sign-in, token refresh, and table calls. */
export class SupabaseClient {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private session: Session | null = null;
  private user: string | null = null;

  constructor(private readonly options: SupabaseClientOptions) {
    this.base = trimTrailingSlashes(options.url);
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  /** The signed-in user's id. */
  async userId(): Promise<string> {
    await this.token();
    if (!this.user) throw new CloudError(0, "sign-in response had no user id");
    return this.user;
  }

  select(table: string, query: Record<string, string> = {}): Promise<Row[]> {
    return this.rows("GET", table, { query });
  }

  /** Inserts one row or an array of rows. With `returning`, the inserted rows come back. */
  async insert(table: string, row: Row | Row[], options: { returning?: boolean } = {}): Promise<Row[]> {
    return this.rows("POST", table, { body: row, prefer: options.returning ? "return=representation" : "return=minimal" });
  }

  /** Updates the rows matching `filter` (PostgREST filters, e.g. `{ id: "eq.1" }`) and returns them. */
  update(table: string, filter: Record<string, string>, patch: Row): Promise<Row[]> {
    return this.rows("PATCH", table, { query: filter, body: patch, prefer: "return=representation" });
  }

  async request(method: string, path: string, options: RequestOptions = {}): Promise<unknown> {
    let signedInAgain = false;
    for (;;) {
      const token = await this.token();
      const { status, text } = await this.send(method, `${this.base}/rest/v1/${path}${queryString(options.query)}`, {
        authorization: `Bearer ${token}`,
        ...(options.prefer ? { prefer: options.prefer } : {}),
      }, options.body, `${method} ${path}`);
      if (status === 401 && !signedInAgain) {
        signedInAgain = true;
        await this.signIn();
        continue;
      }
      if (status < 200 || status >= 300) throw new CloudError(status, `${method} ${path} failed with HTTP ${status}`);
      return parseJson(text, status);
    }
  }

  private async rows(method: string, table: string, options: RequestOptions): Promise<Row[]> {
    const result = await this.request(method, table, options);
    return Array.isArray(result) ? (result as Row[]) : [];
  }

  /** A valid access token: signs in the first time, refreshes shortly before expiry. */
  private async token(): Promise<string> {
    if (!this.session) await this.signIn();
    else if (this.now() >= this.session.expiresAt - REFRESH_MARGIN_MS) await this.refresh();
    return (this.session as Session).accessToken;
  }

  private async refresh(): Promise<void> {
    try {
      const current = this.session as Session;
      await this.authenticate("refresh_token", { refresh_token: current.refreshToken });
    } catch (error) {
      // A refresh token the server no longer accepts: sign in with the password instead.
      if (error instanceof CloudError && error.status >= 400 && error.status < 500) return this.signIn();
      throw error;
    }
  }

  private signIn(): Promise<void> {
    return this.authenticate("password", { email: this.options.email, password: this.options.password });
  }

  private async authenticate(grant: string, body: Record<string, unknown>): Promise<void> {
    const label = grant === "password" ? "sign-in" : "token refresh";
    const { status, text } = await this.send("POST", `${this.base}/auth/v1/token?grant_type=${grant}`, {}, body, label);
    if (status < 200 || status >= 300) throw new CloudError(status, `${label} failed with HTTP ${status}`);
    const data = parseJson(text, status) as Row | null;
    if (typeof data?.access_token !== "string" || typeof data.refresh_token !== "string") {
      throw new CloudError(status, `${label} response was not understood`);
    }
    const seconds = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600;
    this.session = { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: this.now() + seconds * 1000 };
    if (typeof data.user?.id === "string") this.user = data.user.id;
  }

  /** One HTTP call with the API key, a JSON body and a timeout. Never puts the body or keys in an error. */
  private async send(
    method: string,
    url: string,
    headers: Record<string, string>,
    body: unknown,
    label: string,
  ): Promise<{ status: number; text: string }> {
    try {
      const response = await this.fetchFn(url, {
        method,
        headers: { apikey: this.options.anonKey, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return { status: response.status, text: await response.text() };
    } catch {
      throw new CloudError(0, `${label} got no response (network error or timeout)`);
    }
  }
}

function queryString(query: Record<string, string> | undefined): string {
  if (!query || Object.keys(query).length === 0) return "";
  return `?${new URLSearchParams(query).toString()}`;
}

function parseJson(text: string, status: number): unknown {
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new CloudError(status, "response was not valid JSON");
  }
}
