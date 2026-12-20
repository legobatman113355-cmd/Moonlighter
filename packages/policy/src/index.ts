import { readFileSync } from "node:fs";
import picomatch from "picomatch";
import { parse } from "yaml";

export type Action = "block" | "ask";

export type Profile = "default" | "build";

export interface Policy {
  /** `build` relaxes the content rules for test files and allows migrations. Default `default`. */
  profile?: Profile;
  presets: {
    no_database_changes?: boolean;
    no_secrets?: boolean;
    no_push_to_main?: boolean;
    no_force_push?: boolean;
    no_publish?: boolean;
    no_prod_network?: boolean;
  };
  allowed_paths: string[];
  max_files_per_change: number;
  custom: { id: string; deny_if: string; action: Action | "allow" }[];
  tripwires: { env: string }[];
}

/** One changed file, as the Verifier sees it. */
export interface FileChange {
  path: string;
  before: string | null;
  after: string | null;
}

export interface Violation {
  rule: string;
  action: Action | "tripwire";
  detail: string;
}

export function loadPolicy(file: string): Policy {
  const raw = (parse(readFileSync(file, "utf8")) ?? {}) as Partial<Policy>;
  if (!Array.isArray(raw.allowed_paths) || raw.allowed_paths.length === 0) {
    throw new Error(`${file}: allowed_paths must list at least one glob`);
  }
  const profile = raw.profile ?? "default";
  if (profile !== "default" && profile !== "build") {
    throw new Error(`${file}: profile must be "default" or "build", got ${JSON.stringify(profile)}`);
  }
  return {
    profile,
    presets: raw.presets ?? {},
    allowed_paths: raw.allowed_paths,
    max_files_per_change: raw.max_files_per_change ?? 8,
    custom: raw.custom ?? [],
    tripwires: raw.tripwires ?? [],
  };
}

const matches = (globs: string[], path: string) => picomatch.isMatch(path, globs, { dot: true, nocase: true });

const SECRET_PATHS = [
  "**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/*.p12", "**/*.pfx",
  "**/id_rsa*", "**/.npmrc", "**/credentials*", "**/secrets*",
];
const SECRET_CONTENT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bsk-[A-Za-z0-9_-]{32,}\b/,
];
const DB_PATHS = ["**/migrations/**", "**/migrate/**", "**/*.sql", "**/schema.prisma"];
const DB_CONTENT = [
  /\b(DROP\s+(TABLE|DATABASE)|TRUNCATE\s+TABLE|ALTER\s+TABLE|DELETE\s+FROM|INSERT\s+INTO)\b/i,
  /\b(psql|mysql|mongosh|redis-cli)\s/,
];
const BUILD_SECRET_CONTENT = [/\bsbp_[A-Za-z0-9]{20,}\b/, /\brnd_[A-Za-z0-9]{20,}\b/];
const DB_PATHS_BUILD = ["**/migrate/**", "**/*.sql", "**/schema.prisma"];
const MIGRATION_PATHS = ["**/migrations/**"];
const TEST_FILE = /(^|\/)(tests?|spec|__tests__)\//i;
const TEST_FILE_NAME = /\.(test|spec)\.[^./]+$/i;
const VAULT_ENV_NAME = /_(TOKEN|API_KEY|SECRET|SERVICE_KEY)$/;
const MIN_VAULT_VALUE = 8;
const PUBLISH_CONTENT = [/\bnpm\s+publish\b/, /\bdocker\s+push\b/, /\btwine\s+upload\b/];
const PROD_CONTENT = [/https?:\/\/(prod|production)[.-]/i];

/** Lines present in `after` more often than in `before`. */
export function addedLines(before: string | null, after: string | null): string[] {
  if (after === null) return [];
  const seen = new Map<string, number>();
  for (const line of (before ?? "").split(/\r?\n/)) seen.set(line, (seen.get(line) ?? 0) + 1);
  return after.split(/\r?\n/).filter((line) => {
    const left = seen.get(line) ?? 0;
    if (left > 0) seen.set(line, left - 1);
    return left === 0;
  });
}

function majorBumps(change: FileChange): string[] {
  if (change.before === null || change.after === null) return [];
  const deps = (text: string): Record<string, string> => {
    const pkg = JSON.parse(text);
    return { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies };
  };
  const major = (range: string) => /\d+/.exec(range)?.[0];
  let before: Record<string, string>, after: Record<string, string>;
  try {
    before = deps(change.before);
    after = deps(change.after);
  } catch {
    return [`${change.path} could not be parsed`];
  }
  return Object.entries(after)
    .filter(([name, range]) => name in before && major(before[name]!) !== major(range))
    .map(([name, range]) => `${name}: ${before[name]} -> ${range}`);
}

type Detector = (change: FileChange) => string[];

/** `deny_if` values a custom rule can use. */
const CUSTOM_DETECTORS: Record<string, Detector> = {
  "package.json major version change": (c) => (/(^|\/)package\.json$/.test(c.path) ? majorBumps(c) : []),
};

function isTestFile(path: string): boolean {
  return TEST_FILE.test(path) || TEST_FILE_NAME.test(path);
}

/** Values of environment variables that look like credentials (at least 8 characters). */
export function vaultValuesFromEnv(env: Record<string, string | undefined>): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (VAULT_ENV_NAME.test(name) && value !== undefined && value.length >= MIN_VAULT_VALUE) values.add(value);
  }
  return [...values];
}

export function checkChanges(policy: Policy, changes: FileChange[], extras: { secretValues?: string[] } = {}): Violation[] {
  const out: Violation[] = [];
  const p = policy.presets;
  const build = policy.profile === "build";
  const secretValues = (extras.secretValues ?? []).filter((value) => value.length >= MIN_VAULT_VALUE);
  const block = (rule: string, detail: string) => out.push({ rule, action: "block", detail });

  if (changes.length > policy.max_files_per_change) {
    block("max_files_per_change", `${changes.length} files changed, limit is ${policy.max_files_per_change}`);
  }

  const customPaths = policy.custom.some((r) => r.deny_if === "package.json major version change");
  for (const change of changes) {
    const added = addedLines(change.before, change.after).join("\n");
    const hit = (patterns: RegExp[]) => patterns.some((re) => re.test(added));
    const relaxed = build && isTestFile(change.path);
    const inMigrations = build && matches(MIGRATION_PATHS, change.path);

    const isManifest = customPaths && /(^|\/)package\.json$/.test(change.path);
    if (!isManifest && !matches(policy.allowed_paths, change.path)) block("allowed_paths", change.path);
    if (p.no_secrets && (matches(SECRET_PATHS, change.path) || hit(SECRET_CONTENT) || (build && hit(BUILD_SECRET_CONTENT)))) {
      block("no_secrets", change.path);
    }
    if (p.no_database_changes && !relaxed && !inMigrations) {
      if (matches(build ? DB_PATHS_BUILD : DB_PATHS, change.path) || hit(DB_CONTENT)) {
        block("no_database_changes", change.path);
      }
    }
    if (p.no_publish && !relaxed && hit(PUBLISH_CONTENT)) block("no_publish", change.path);
    if (p.no_prod_network && !relaxed && hit(PROD_CONTENT)) block("no_prod_network", change.path);
    if (secretValues.some((value) => added.includes(value))) {
      out.push({ rule: "vault_token", action: "tripwire", detail: `${change.path} contains a value from the secret vault` });
    }

    for (const wire of policy.tripwires) {
      if (added.includes(wire.env)) out.push({ rule: "tripwire", action: "tripwire", detail: `${change.path} touches ${wire.env}` });
    }
    for (const rule of policy.custom) {
      if (rule.action === "allow") continue;
      const detect = CUSTOM_DETECTORS[rule.deny_if];
      if (!detect) throw new Error(`guardrail ${rule.id}: unknown deny_if "${rule.deny_if}"`);
      for (const detail of detect(change)) out.push({ rule: rule.id, action: rule.action, detail });
    }
  }
  return out;
}

/** Enforced in code on every push the crew makes, independent of the diff checks. */
export function assertPushAllowed(branch: string, baseBranch: string): void {
  const protectedNames = new Set(["main", "master", baseBranch]);
  if (!branch.startsWith("moonlighter/") || protectedNames.has(branch)) {
    throw new Error(`no_push_to_main: refusing to push "${branch}"`);
  }
}
