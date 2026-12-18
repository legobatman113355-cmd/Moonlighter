import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The server sends: default-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self' data:
// Anything below would be blocked by it, or opens the door to untrusted text becoming markup.
const publicDir = new URL("../public/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, publicDir), "utf8");
const scripts = readdirSync(publicDir).filter((name) => name.endsWith(".js"));

describe("the phone app respects the Content-Security-Policy", () => {
  const html = read("index.html");

  it("index.html has no inline style, handler or script body", () => {
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
    const tags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(tags.length).toBeGreaterThan(0);
    for (const [, attrs, content] of tags) {
      expect(attrs).toMatch(/\ssrc="[^"]+"/);
      expect(content!.trim()).toBe("");
    }
    expect(html).not.toMatch(/<style\b/i);
  });

  it("index.html loads nothing from outside", () => {
    expect(html).not.toMatch(/(?:src|href)\s*=\s*"(?:https?:)?\/\//i);
  });

  it("index.html uses a real tablist of buttons", () => {
    expect(html).toContain('role="tablist"');
    expect(html.match(/<button[^>]*role="tab"/g)).toHaveLength(4);
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1');
    expect(html).toContain('<link rel="manifest" href="manifest.webmanifest">');
  });

  it("the scripts never use innerHTML, eval, inline styles or inline handlers", () => {
    expect(scripts).toEqual(expect.arrayContaining(["app.js", "api.js", "logic.js", "sw.js"]));
    for (const name of scripts) {
      const source = read(name);
      expect(source, name).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
      expect(source, name).not.toMatch(/\beval\s*\(/);
      expect(source, name).not.toMatch(/new\s+Function\b/);
      expect(source, name).not.toMatch(/\.style\b|cssText/);
      expect(source, name).not.toMatch(/setAttribute\(\s*["'](?:style|on)/i);
      expect(source, name).not.toMatch(/\bstyle\s*=/);
      expect(source, name).not.toMatch(/window\.confirm|\bconfirm\(|\balert\(/);
      expect(source, name).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    }
  });

  it("the stylesheet loads nothing from outside", () => {
    const css = read("styles.css");
    expect(css).not.toMatch(/@import|url\(\s*["']?https?:/i);
    expect(css).toContain("prefers-color-scheme: dark");
    expect(css).toContain("prefers-reduced-motion");
    expect(css).toContain("safe-area-inset");
  });
});
