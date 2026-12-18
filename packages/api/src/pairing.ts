import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** A pairing token is good for this long. */
export const PAIRING_TTL_MS = 5 * 60_000;
const MAX_NAME_CHARS = 40;
const RATE_LIMIT_FAILURES = 5;
const RATE_LIMIT_WINDOW_MS = 60_000;

export interface Device {
  name: string;
  /** SHA-256 of the device key, hex. The key itself is never stored. */
  hash: string;
  createdAt: string;
}

interface PairingFile {
  hash: string;
  expiresAt: number;
}

export const pairingFile = (stateDir: string): string => join(stateDir, "pairing.json");
export const devicesFile = (stateDir: string): string => join(stateDir, "devices.json");

const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();
const newSecret = (): string => randomBytes(32).toString("base64url");

/** Whether two secrets match, comparing their hashes in constant time. */
export function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

/** Writes a JSON file atomically (temp file, then rename). */
function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(value));
  renameSync(`${file}.tmp`, file);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export interface PairingToken {
  token: string;
  expiresAt: number;
}

/** Creates a one-time pairing token, replacing any earlier one. Only its hash is stored. */
export function createPairingToken(stateDir: string, now: number = Date.now()): PairingToken {
  const token = newSecret();
  const expiresAt = now + PAIRING_TTL_MS;
  const file: PairingFile = { hash: sha256(token).toString("hex"), expiresAt };
  writeJsonAtomic(pairingFile(stateDir), file);
  return { token, expiresAt };
}

/** The address the phone opens, and a warning when the phone cannot reach it. */
export function pairingUrl(host: string, port: number, token: string): { url: string; warning: string | null } {
  const local = host === "127.0.0.1" || host === "localhost" || host === "::1";
  return {
    url: `http://${host.includes(":") ? `[${host}]` : host}:${port}/#pair=${token}`,
    warning: local
      ? `api.host is ${host}, which a phone cannot reach. Set api.host in moonlighter.yaml to this machine's Tailscale address.`
      : null,
  };
}

/**
 * Uses the pairing token once. True when it matches the stored one and has not expired;
 * the stored token is then gone. An expired token is removed too.
 */
export function consumePairingToken(stateDir: string, token: string, now: number = Date.now()): boolean {
  const stored = readJson(pairingFile(stateDir)) as Partial<PairingFile> | null;
  if (typeof stored?.hash !== "string" || typeof stored.expiresAt !== "number") return false;
  if (now > stored.expiresAt) {
    rmSync(pairingFile(stateDir), { force: true });
    return false;
  }
  const given = sha256(token);
  const wanted = Buffer.from(stored.hash, "hex");
  if (wanted.length !== given.length || !timingSafeEqual(given, wanted)) return false;
  rmSync(pairingFile(stateDir), { force: true });
  return true;
}

export function listDevices(stateDir: string): Device[] {
  const stored = readJson(devicesFile(stateDir));
  if (!Array.isArray(stored)) return [];
  return stored.filter(
    (d): d is Device => typeof d?.name === "string" && typeof d.hash === "string" && typeof d.createdAt === "string",
  );
}

/** Keeps printable characters only and cuts the name to 40 characters. "phone" when nothing is left. */
export function cleanDeviceName(name: unknown): string {
  const text = typeof name === "string" ? name : "";
  const printable = [...text].filter((c) => c.codePointAt(0)! >= 32 && c.codePointAt(0) !== 127).join("");
  return printable.trim().slice(0, MAX_NAME_CHARS).trim() || "phone";
}

/** Stores a new device and returns its key. This is the only time the key exists in plain text. */
export function addDevice(stateDir: string, name: unknown, now: number = Date.now()): string {
  const key = newSecret();
  const device: Device = { name: cleanDeviceName(name), hash: sha256(key).toString("hex"), createdAt: new Date(now).toISOString() };
  writeJsonAtomic(devicesFile(stateDir), [...listDevices(stateDir), device]);
  return key;
}

/** True when the key belongs to a paired device. Every stored hash is compared. */
export function verifyDeviceKey(stateDir: string, key: string): boolean {
  const given = sha256(key);
  let found = false;
  for (const device of listDevices(stateDir)) {
    const stored = Buffer.from(device.hash, "hex");
    if (stored.length === given.length && timingSafeEqual(stored, given)) found = true;
  }
  return found;
}

/** Removes every device with this name. Returns how many were removed. */
export function revokeDevice(stateDir: string, name: string): number {
  const devices = listDevices(stateDir);
  const kept = devices.filter((d) => d.name !== name);
  if (kept.length !== devices.length) writeJsonAtomic(devicesFile(stateDir), kept);
  return devices.length - kept.length;
}

/** The lines `moonlighter devices` prints. */
export function describeDevices(devices: Device[]): string[] {
  if (devices.length === 0) return ["No paired devices. Run `moonlighter pair` to add one."];
  return devices.map((d) => `${d.name}  paired ${d.createdAt}`);
}

export interface RateLimiter {
  /** Seconds the caller must wait, or 0 when attempts are allowed. */
  blockedFor(): number;
  recordFailure(): void;
}

/** After 5 failures within a minute, everything is refused for the next minute. In memory only. */
export function createRateLimiter(now: () => number = Date.now): RateLimiter {
  let failures: number[] = [];
  let blockedUntil = 0;
  return {
    blockedFor() {
      return Math.max(0, Math.ceil((blockedUntil - now()) / 1000));
    },
    recordFailure() {
      const t = now();
      failures = failures.filter((at) => t - at < RATE_LIMIT_WINDOW_MS);
      failures.push(t);
      if (failures.length >= RATE_LIMIT_FAILURES) {
        blockedUntil = t + RATE_LIMIT_WINDOW_MS;
        failures = [];
      }
    },
  };
}
