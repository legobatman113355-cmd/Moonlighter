import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  PAIRING_TTL_MS,
  addDevice,
  cleanDeviceName,
  consumePairingToken,
  createPairingToken,
  createRateLimiter,
  describeDevices,
  devicesFile,
  listDevices,
  pairingFile,
  pairingUrl,
  revokeDevice,
  sameSecret,
  verifyDeviceKey,
} from "./pairing.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-pairing-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

let n = 0;
const dir = () => join(root, `s${n++}`);

describe("pairing token", () => {
  it("stores only a hash, atomically, and expires after 5 minutes", () => {
    const d = dir();
    const { token, expiresAt } = createPairingToken(d, 1000);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(expiresAt).toBe(1000 + PAIRING_TTL_MS);
    const text = readFileSync(pairingFile(d), "utf8");
    expect(text).not.toContain(token);
    expect(JSON.parse(text)).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), expiresAt });
    expect(readdirSync(d).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("is single use", () => {
    const d = dir();
    const { token } = createPairingToken(d, 1000);
    expect(consumePairingToken(d, token, 2000)).toBe(true);
    expect(consumePairingToken(d, token, 2000)).toBe(false);
    expect(existsSync(pairingFile(d))).toBe(false);
  });

  it("refuses a wrong token and keeps the right one usable", () => {
    const d = dir();
    const { token } = createPairingToken(d, 1000);
    expect(consumePairingToken(d, "nope", 1001)).toBe(false);
    expect(consumePairingToken(d, token, 1001)).toBe(true);
  });

  it("refuses an expired token, at the boundary and after, and removes it", () => {
    const d = dir();
    const { token, expiresAt } = createPairingToken(d, 1000);
    expect(consumePairingToken(d, token, expiresAt + 1)).toBe(false);
    expect(existsSync(pairingFile(d))).toBe(false);
    const again = createPairingToken(d, 1000);
    expect(consumePairingToken(d, again.token, again.expiresAt)).toBe(true);
  });

  it("is replaced by a newer token", () => {
    const d = dir();
    const first = createPairingToken(d, 1000);
    const second = createPairingToken(d, 1000);
    expect(consumePairingToken(d, first.token, 1001)).toBe(false);
    expect(consumePairingToken(d, second.token, 1001)).toBe(true);
  });

  it("refuses when nothing or garbage is stored", () => {
    const d = dir();
    expect(consumePairingToken(d, "x", 0)).toBe(false);
    mkdirSync(d, { recursive: true });
    writeFileSync(pairingFile(d), "not json");
    expect(consumePairingToken(d, "x", 0)).toBe(false);
    writeFileSync(pairingFile(d), JSON.stringify({ hash: "zz", expiresAt: 5 }));
    expect(consumePairingToken(d, "x", 0)).toBe(false);
  });
});

describe("pairingUrl", () => {
  it("warns when the host is local", () => {
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      expect(pairingUrl(host, 8787, "t").warning).toContain("Tailscale");
    }
    expect(pairingUrl("127.0.0.1", 8787, "tok")).toMatchObject({ url: "http://127.0.0.1:8787/#pair=tok" });
  });

  it("has no warning for a reachable host and brackets IPv6", () => {
    expect(pairingUrl("100.64.0.9", 9, "t")).toEqual({ url: "http://100.64.0.9:9/#pair=t", warning: null });
    expect(pairingUrl("fd7a::1", 9, "t").url).toBe("http://[fd7a::1]:9/#pair=t");
  });
});

describe("devices", () => {
  it("adds a device, stores only the hash and verifies its key", () => {
    const d = dir();
    const key = addDevice(d, "My Phone", Date.parse("2026-12-18T00:00:00Z"));
    expect(Buffer.from(key, "base64url")).toHaveLength(32);
    expect(readFileSync(devicesFile(d), "utf8")).not.toContain(key);
    expect(listDevices(d)).toEqual([{ name: "My Phone", hash: expect.stringMatching(/^[0-9a-f]{64}$/), createdAt: "2026-12-18T00:00:00.000Z" }]);
    expect(verifyDeviceKey(d, key)).toBe(true);
    expect(verifyDeviceKey(d, "wrong")).toBe(false);
    expect(verifyDeviceKey(dir(), key)).toBe(false);
  });

  it("cleans names: truncates to 40, strips control characters, defaults to phone", () => {
    expect(cleanDeviceName("x".repeat(60))).toHaveLength(40);
    expect(cleanDeviceName("  a\u0007b\n ")).toBe("ab");
    expect(cleanDeviceName("")).toBe("phone");
    expect(cleanDeviceName(5)).toBe("phone");
    expect(cleanDeviceName(undefined)).toBe("phone");
  });

  it("revokes by name and the key stops working", () => {
    const d = dir();
    const a = addDevice(d, "a");
    const b = addDevice(d, "b");
    expect(revokeDevice(d, "missing")).toBe(0);
    expect(revokeDevice(d, "a")).toBe(1);
    expect(verifyDeviceKey(d, a)).toBe(false);
    expect(verifyDeviceKey(d, b)).toBe(true);
    expect(listDevices(d).map((x) => x.name)).toEqual(["b"]);
  });

  it("tolerates a missing or corrupt file and describes the list", () => {
    const d = dir();
    expect(listDevices(d)).toEqual([]);
    expect(describeDevices([])[0]).toContain("moonlighter pair");
    mkdirSync(d, { recursive: true });
    writeFileSync(devicesFile(d), JSON.stringify([{ name: "ok", hash: "h", createdAt: "c" }, { name: 1 }, null]));
    expect(listDevices(d)).toHaveLength(1);
    expect(describeDevices(listDevices(d))).toEqual(["ok  paired c"]);
    writeFileSync(devicesFile(d), "{");
    expect(listDevices(d)).toEqual([]);
  });

  it("compares secrets by hash", () => {
    expect(sameSecret("a", "a")).toBe(true);
    expect(sameSecret("a", "b")).toBe(false);
  });
});

describe("rate limiter", () => {
  it("blocks for a minute after 5 failures within a minute", () => {
    let t = 0;
    const limiter = createRateLimiter(() => t);
    for (let i = 0; i < 4; i++) limiter.recordFailure();
    expect(limiter.blockedFor()).toBe(0);
    limiter.recordFailure();
    expect(limiter.blockedFor()).toBe(60);
    t = 59_000;
    expect(limiter.blockedFor()).toBe(1);
    t = 60_000;
    expect(limiter.blockedFor()).toBe(0);
  });

  it("forgets failures older than a minute", () => {
    let t = 0;
    const limiter = createRateLimiter(() => t);
    for (let i = 0; i < 4; i++) limiter.recordFailure();
    t = 61_000;
    limiter.recordFailure();
    expect(limiter.blockedFor()).toBe(0);
  });
});
