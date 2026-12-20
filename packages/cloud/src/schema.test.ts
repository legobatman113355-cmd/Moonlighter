import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const schema = readFileSync(fileURLToPath(new URL("../../../supabase/schema.sql", import.meta.url)), "utf8");
const TYPES = ["prompt", "topup", "stop", "instruction", "approve", "reject"];

function typeChecks(): string[] {
  return schema.split(/\r?\n/).filter((line) => line.includes("type in ("));
}

describe("supabase schema command types", () => {
  it("lists every command type in the table definition and in the widened constraint", () => {
    const checks = typeChecks();
    expect(checks).toHaveLength(2);
    for (const line of checks) {
      for (const type of TYPES) expect(line).toContain(`'${type}'`);
    }
  });

  it("widens the constraint idempotently", () => {
    expect(schema).toContain("drop constraint if exists commands_type_check");
    expect(schema).toContain("add constraint commands_type_check");
    expect(schema.indexOf("drop constraint if exists commands_type_check")).toBeLessThan(schema.indexOf("add constraint commands_type_check"));
  });

  it("keeps row level security and the owner policy", () => {
    expect(schema).toContain("alter table public.commands enable row level security");
    expect(schema).toContain("using (user_id = auth.uid()) with check (user_id = auth.uid())");
    expect(schema).toContain("revoke all on public.sessions, public.events, public.commands from anon");
  });
});
