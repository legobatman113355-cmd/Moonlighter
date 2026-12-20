import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { resourceName } from "./names.ts";

describe("resourceName", () => {
  it("slugs the plan name and appends six hex of the night hash", () => {
    const hash = createHash("sha256").update("night-1").digest("hex").slice(0, 6);
    expect(resourceName("My Cool App!", "night-1")).toBe(`my-cool-app-${hash}`);
  });

  it("is deterministic and differs per night", () => {
    expect(resourceName("app", "a")).toBe(resourceName("app", "a"));
    expect(resourceName("app", "a")).not.toBe(resourceName("app", "b"));
  });

  it("limits the slug to 30 characters and trims dashes", () => {
    const name = resourceName("  --A very very very long plan name indeed--  ", "n");
    const slug = name.slice(0, name.length - 7);
    expect(slug.length).toBeLessThanOrEqual(30);
    expect(slug.startsWith("-")).toBe(false);
    expect(slug.endsWith("-")).toBe(false);
    expect(name).toMatch(/^[a-z0-9-]+-[0-9a-f]{6}$/);
  });
});
