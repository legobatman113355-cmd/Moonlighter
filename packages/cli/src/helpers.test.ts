import { describe, expect, it } from "vitest";
import { checkPrompt, childArgs, cloudWiring } from "./helpers.ts";

const env = {
  SUPABASE_URL: "https://x.supabase.co",
  SUPABASE_ANON_KEY: "anon",
  MOONLIGHTER_EMAIL: "me@example.com",
  MOONLIGHTER_PASSWORD: "pw",
};

describe("checkPrompt", () => {
  it("accepts a normal prompt unchanged", () => {
    expect(checkPrompt("fix it")).toEqual({ ok: true, text: "fix it" });
  });

  it("refuses a missing, empty or over-long prompt", () => {
    for (const bad of [undefined, "", "   ", "a".repeat(2001)]) {
      expect(checkPrompt(bad).ok).toBe(false);
    }
    expect(checkPrompt(undefined)).toMatchObject({ message: expect.stringContaining("usage") });
    expect(checkPrompt("a".repeat(2001))).toMatchObject({ message: expect.stringContaining("longer") });
  });
});

describe("cloudWiring", () => {
  it("is off when the config disables the cloud, whatever the environment holds", () => {
    expect(cloudWiring({ enabled: false, syncSeconds: 4 }, env)).toEqual({ status: "off" });
  });

  it("is ready when enabled and every variable is present", () => {
    const wiring = cloudWiring({ enabled: true, syncSeconds: 4 }, env);
    expect(wiring.status).toBe("ready");
  });

  it("names only the missing variables, never their values", () => {
    const wiring = cloudWiring({ enabled: true, syncSeconds: 4 }, { ...env, MOONLIGHTER_PASSWORD: undefined, SUPABASE_ANON_KEY: "" });
    expect(wiring).toEqual({ status: "missing", missing: ["SUPABASE_ANON_KEY", "MOONLIGHTER_PASSWORD"] });
    expect(JSON.stringify(wiring)).not.toContain("me@example.com");
  });
});

describe("childArgs", () => {
  it("maps start and serve to their hidden loop commands and leaves the rest", () => {
    expect(childArgs(["start", "--config", "a.yaml"])).toEqual(["night", "--config", "a.yaml"]);
    expect(childArgs(["serve", "--config", "a.yaml"])).toEqual(["serve-loop", "--config", "a.yaml"]);
  });
});
