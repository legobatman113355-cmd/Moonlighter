// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const path = "../public/config.example.js";

describe("config.example.js", () => {
  it("defines an empty, documented window.MOONLIGHTER_CONFIG that the app treats as not set up", async () => {
    await import(/* @vite-ignore */ path);
    const config = (globalThis as any).window.MOONLIGHTER_CONFIG;
    expect(config).toEqual({ url: "", anonKey: "" });
    const logicPath = "../public/logic.js";
    const { readConfig }: any = await import(/* @vite-ignore */ logicPath);
    expect(readConfig(config)).toBeNull();
    const source = readFileSync(join(import.meta.dirname, "..", "public", "config.example.js"), "utf8");
    expect(source).toContain("config.js");
    expect(source).toContain("service_role");
  });
});
