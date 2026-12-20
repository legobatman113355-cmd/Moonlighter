import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MAX_PLAN_BYTES, readPlanFile } from "./plan-file.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-planfile-"));
const outside = mkdtempSync(join(tmpdir(), "moonlighter-outside-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

mkdirSync(join(root, "plans"));
writeFileSync(join(root, "plan.md"), "# plan");
writeFileSync(join(root, "plans", "nested.md"), "nested");
writeFileSync(join(root, "notes.txt"), "text");
writeFileSync(join(outside, "secret.md"), "outside");
writeFileSync(join(root, "big.md"), "x".repeat(MAX_PLAN_BYTES + 1));

describe("readPlanFile", () => {
  it("reads a .md file in the folder, by relative or absolute path, and in a subfolder", () => {
    expect(readPlanFile("plan.md", root)).toBe("# plan");
    expect(readPlanFile(join(root, "plan.md"), root)).toBe("# plan");
    expect(readPlanFile("plans/nested.md", root)).toBe("nested");
  });

  it("accepts the extension in any case", () => {
    writeFileSync(join(root, "UPPER.MD"), "upper");
    expect(readPlanFile("UPPER.MD", root)).toBe("upper");
  });

  it("refuses a path outside the folder, with or without dots", () => {
    expect(() => readPlanFile(join(outside, "secret.md"), root)).toThrow(/inside the current folder/);
    expect(() => readPlanFile("../secret.md", root)).toThrow();
  });

  it("refuses other extensions, a missing file, a directory and a null byte", () => {
    expect(() => readPlanFile("notes.txt", root)).toThrow(/\.md/);
    expect(() => readPlanFile("missing.md", root)).toThrow(/No such file/);
    expect(() => readPlanFile("plans", root)).toThrow();
    mkdirSync(join(root, "dir.md"));
    expect(() => readPlanFile("dir.md", root)).toThrow(/regular file/);
    expect(() => readPlanFile("plan.md\0.txt", root)).toThrow(/not valid/);
  });

  it("refuses a file that is too large", () => {
    expect(() => readPlanFile("big.md", root)).toThrow(/larger than/);
  });

  it("follows a link only when the real file is inside the folder", () => {
    let linked = true;
    try {
      symlinkSync(join(outside, "secret.md"), join(root, "link.md"));
    } catch {
      linked = false;
    }
    if (linked) expect(() => readPlanFile("link.md", root)).toThrow(/inside the current folder/);
    else expect(linked).toBe(false);
  });
});
