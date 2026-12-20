import { describe, expect, it } from "vitest";
import { describeMissing, loadCloudCredentials } from "./credentials.ts";

const env = {
  SUPABASE_URL: "https://abc.supabase.co",
  SUPABASE_ANON_KEY: "anon",
  MOONLIGHTER_EMAIL: "me@example.com",
  MOONLIGHTER_PASSWORD: "pw",
};

describe("loadCloudCredentials", () => {
  it("reads the four variables", () => {
    expect(loadCloudCredentials(env)).toEqual({ url: env.SUPABASE_URL, anonKey: "anon", email: "me@example.com", password: "pw" });
    expect(describeMissing(env)).toEqual([]);
  });

  it("defaults to process.env", () => {
    expect(typeof describeMissing()).toBe("object");
    expect(loadCloudCredentials({})).toBeNull();
  });

  it("allows http only for localhost", () => {
    expect(loadCloudCredentials({ ...env, SUPABASE_URL: "http://127.0.0.1:5000" })).not.toBeNull();
    expect(loadCloudCredentials({ ...env, SUPABASE_URL: "http://localhost:5000" })).not.toBeNull();
    for (const url of ["http://example.com", "ftp://x", "not a url", "https//x"]) {
      expect(loadCloudCredentials({ ...env, SUPABASE_URL: url })).toBeNull();
    }
  });

  it.each(Object.keys(env))("returns null without %s", (name) => {
    expect(loadCloudCredentials({ ...env, [name]: "  " })).toBeNull();
    expect(loadCloudCredentials({ ...env, [name]: undefined })).toBeNull();
  });
});

describe("describeMissing", () => {
  it("names the missing variables and never their values", () => {
    const text = describeMissing({ SUPABASE_URL: "http://secret.example", MOONLIGHTER_PASSWORD: "hunter2" }).join(" | ");
    expect(text).toContain("SUPABASE_ANON_KEY");
    expect(text).toContain("MOONLIGHTER_EMAIL");
    expect(text).toContain("must start with https://");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("secret.example");
    expect(describeMissing({ ...env, SUPABASE_URL: "" })).toEqual(["SUPABASE_URL"]);
  });
});
