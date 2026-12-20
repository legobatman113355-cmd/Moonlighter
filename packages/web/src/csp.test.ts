import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const publicDir = new URL("../public/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, publicDir), "utf8");
const scripts = readdirSync(publicDir).filter((name) => name.endsWith(".js"));

describe("the web app respects its Content-Security-Policy", () => {
  const html = read("index.html");

  it("the policy is sent as a header from vercel.json, with one named Supabase host and no wildcard", () => {
    const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
    const all = config.headers[0].headers as { key: string; value: string }[];
    const policy = all.find((item) => item.key === "Content-Security-Policy")?.value;
    expect(policy).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://YOUR-PROJECT-REF.supabase.co; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(policy).not.toContain("*");
    expect(all.map((item) => item.key)).toEqual(expect.arrayContaining(["X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy"]));
  });

  it("index.html carries no policy of its own, so the header is the single source", () => {
    expect(html).not.toMatch(/Content-Security-Policy/i);
  });

  it("index.html has no inline style, handler or script body, and loads nothing from outside", () => {
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/(?:src|href)\s*=\s*"(?:https?:)?\/\//i);
    const tags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(tags.length).toBe(2);
    for (const [, attrs, content] of tags) {
      expect(attrs).toMatch(/\ssrc="[^"]+"/);
      expect(content!.trim()).toBe("");
    }
  });

  it("index.html has the landmarks, manifest, toast area and the config script before the module", () => {
    expect(html).toContain('<link rel="manifest" href="manifest.webmanifest">');
    expect(html).toContain('aria-live="polite"');
    expect(html.indexOf('src="config.js"')).toBeGreaterThan(-1);
    expect(html.indexOf('src="config.js"')).toBeLessThan(html.indexOf('type="module"'));
    expect(html).toContain('id="root"');
    expect(html).toContain('id="toasts"');
  });

  it("the scripts never use innerHTML, eval, inline handlers or third parties", () => {
    expect(scripts).toEqual(expect.arrayContaining(["app.js", "store.js", "supabase.js", "logic.js", "icons.js", "sw.js", "config.example.js"]));
    for (const name of scripts) {
      const source = read(name);
      expect(source, name).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
      expect(source, name).not.toMatch(/\beval\s*\(/);
      expect(source, name).not.toMatch(/new\s+Function\b/);
      expect(source, name).not.toMatch(/cssText/);
      expect(source, name).not.toMatch(/\.style\b(?!\.setProperty\()/);
      expect(source, name).not.toMatch(/setAttribute\(\s*["'](?:style|on)/i);
      expect(source, name).not.toMatch(/window\.confirm|\balert\(/);
      expect(source, name).not.toMatch(/console\./);
      expect(source, name).not.toMatch(/https?:\/\/(?!www\.w3\.org|abcdefgh)[a-z0-9]/i);
    }
  });

  it("the password is never written to storage", () => {
    const source = read("supabase.js");
    expect(source).not.toMatch(/setItem\([^)]*password/i);
  });

  it("the stylesheet loads nothing from outside and has the required themes and safeguards", () => {
    const css = read("styles.css");
    expect(css).not.toMatch(/@import|url\(\s*["']?https?:/i);
    expect(css).toContain("prefers-color-scheme: dark");
    expect(css).toContain("prefers-reduced-motion");
    expect(css).toContain("safe-area-inset");
    expect(css).toContain("100dvh");
    for (const colour of ["#F6F3EC", "#EFEBE2", "#2B2A27", "#6F6B62", "#E2DDD0", "#B5573B", "#1E1D1B", "#181715", "#ECE8DF", "#A29D91", "#34322D", "#D9825F"]) {
      expect(css).toContain(colour);
    }
  });

  it("the manifest and icon are present", () => {
    const manifest = JSON.parse(read("manifest.webmanifest"));
    expect(manifest.display).toBe("standalone");
    expect(manifest.icons[0].src).toBe("icon.svg");
    expect(read("icon.svg")).toContain("<svg");
  });
});
