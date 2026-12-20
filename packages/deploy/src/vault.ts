import { readFileSync } from "node:fs";

export const VAULT_NAMES = ["SUPABASE_ACCESS_TOKEN", "RENDER_API_KEY", "VERCEL_TOKEN"] as const;

const MIN_SECRET_LENGTH = 8;

export function loadVault(file: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Error(`vault file ${file} could not be read`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`vault file ${file} is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`vault file ${file} must be a JSON object of names to values`);
  }
  const vault: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || value === "") {
      throw new Error(`vault entry ${name} must be a non-empty string`);
    }
    vault[name] = value;
  }
  return vault;
}

export function redact(text: string, secrets: string[] | Record<string, string>): string {
  const values = Array.isArray(secrets) ? secrets : Object.values(secrets);
  const long = values.filter((value) => value.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
  let result = text;
  for (const value of long) result = result.split(value).join("[redacted]");
  return result;
}
