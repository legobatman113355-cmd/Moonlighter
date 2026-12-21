import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const publicDir = new URL("../public/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, publicDir), "utf8");

describe("the Build view keeps the Content-Security-Policy", () => {
  it("adds no script, so the service worker cache list and index.html stay as they are", () => {
    expect(readdirSync(publicDir).filter((name) => name.endsWith(".js")).sort((a, b) => a.localeCompare(b))).toEqual([
      "app.js",
      "config.example.js",
      "icons.js",
      "logic.js",
      "markdown.js",
      "store.js",
      "supabase.js",
      "sw.js",
    ]);
    const html = read("index.html");
    expect([...html.matchAll(/<script\b/gi)]).toHaveLength(2);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });

  it("builds the view from h() and text, with no markup strings or inline styles", () => {
    const app = read("app.js");
    const start = app.indexOf("function stageItem");
    const end = app.indexOf("function describeCommand");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const view = app.slice(start, end);
    expect(view).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|\.style\b|setAttribute\(\s*["'](?:style|on)/);
    expect(view).toContain("rel: \"noopener noreferrer\"");
  });

  it("styles the view with the existing colour variables and adds no external host", () => {
    const css = read("styles.css");
    const block = css.slice(css.indexOf("/* ---- Build"));
    expect(block).toContain(".bstate-needs_you");
    expect(block).toContain("var(--needs-bg)");
    expect(block).not.toMatch(/#[0-9a-f]{3,8}\b|@import|url\(/i);
  });
});
