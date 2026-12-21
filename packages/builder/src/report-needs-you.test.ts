import { describe, expect, it } from "vitest";
import { renderBuildReport } from "./report.ts";
import type { BuildReportInput } from "./report.ts";

function input(): BuildReportInput {
  return {
    planName: "demo",
    nightId: "night-2",
    milestones: [
      { id: "M1", title: "Stuck one", status: "needs_you", dependsOn: [], tokens: 10, retries: 0, reason: "parked: it ran past its wall-clock limit again on the retry", acceptance: [] },
      { id: "M2", title: "Costly one", status: "needs_you", dependsOn: [], tokens: 900_000, retries: 0, reason: "over budget: used 900000 tokens, more than the cap of 400000 (twice the estimate of 200000)", acceptance: [] },
      { id: "M3", title: "Waiting one", status: "skipped", dependsOn: ["M1"], tokens: 0, retries: 0, acceptance: [] },
    ],
    deploy: { outcomes: [], smoke: [] },
    events: [],
    guardrails: [],
    changes: [],
    tokens: { used: 900_010, budget: 3_000_000 },
    secrets: [],
  } as unknown as BuildReportInput;
}

describe("Needs you section", () => {
  it("lists a parked and an over-budget milestone with the reason and the advice", () => {
    const text = renderBuildReport(input());
    const section = text.slice(text.indexOf("## Needs you"), text.indexOf("## Guardrails"));
    expect(section).toContain("M1");
    expect(section).toContain("parked: it ran past its wall-clock limit again on the retry");
    expect(section).toContain("Check the provider status");
    expect(section).toContain("M2");
    expect(section).toContain("over budget: used 900000 tokens");
    expect(section).toContain("Split the milestone into smaller ones");
  });
});
