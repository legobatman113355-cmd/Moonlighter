export interface CloudCredentials {
  url: string;
  anonKey: string;
  email: string;
  password: string;
}

const VARIABLES = {
  url: "SUPABASE_URL",
  anonKey: "SUPABASE_ANON_KEY",
  email: "MOONLIGHTER_EMAIL",
  password: "MOONLIGHTER_PASSWORD",
} as const;

type Env = Record<string, string | undefined>;

/** https only; plain http is for a local test server. */
function validUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  } catch {
    return false;
  }
}

/** The cloud sign-in details from the environment, or null when any is missing or the URL is not https. */
export function loadCloudCredentials(env: Env = process.env): CloudCredentials | null {
  const read = (name: string): string => env[name]?.trim() ?? "";
  const credentials: CloudCredentials = {
    url: read(VARIABLES.url),
    anonKey: read(VARIABLES.anonKey),
    email: read(VARIABLES.email),
    password: env[VARIABLES.password]?.trim() ? (env[VARIABLES.password] as string) : "",
  };
  if (!credentials.url || !credentials.anonKey || !credentials.email || !credentials.password) return null;
  return validUrl(credentials.url) ? credentials : null;
}

/** Names (never values) of the variables that are missing or unusable. */
export function describeMissing(env: Env = process.env): string[] {
  const problems: string[] = [];
  for (const name of Object.values(VARIABLES)) {
    if (!env[name]?.trim()) problems.push(name);
  }
  const url = env[VARIABLES.url]?.trim();
  if (url && !validUrl(url)) problems.push(`${VARIABLES.url} (must start with https://)`);
  return problems;
}
