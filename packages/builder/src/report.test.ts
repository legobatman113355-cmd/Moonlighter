import { describe, expect, it } from "vitest";
import { renderBuildReport } from "./report.ts";
import type { BuildReportInput } from "./report.ts";

const SECRET = "service-key-123456";

function fixture(): BuildReportInput {
  return {
    planName: "demo-app",
    nightId: "night-1",
    deployedCommit: "abc1234",
    milestones: [
      { id: "M1", title: "Auth", status: "needs_you", dependsOn: [], branch: "ml/m1", tokens: 1200, retries: 2, reason: "tests keep failing", acceptance: [{ line: "npm test passes", ok: false }] },
      { id: "M2", title: "Dashboard", status: "skipped", dependsOn: ["M1"], tokens: 0, retries: 0, acceptance: [] },
      { id: "M3", title: "Landing page", status: "done", dependsOn: [], branch: "ml/m3", commit: "def5678", tokens: 800, retries: 0, acceptance: [{ line: "npm run build succeeds", ok: true }] },
    ],
    deploy: {
      outcomes: [
        { stage: "supabase", status: "done", detail: "created db-1; fake" },
        { stage: "render", status: "rolled_back", url: "https://api.example.test", detail: "the new render deploy was not healthy; rolled back, the previous deploy keeps serving" },
        { stage: "vercel", status: "done", url: "https://web.example.test", detail: "created web-1; fake" },
        { stage: "smoke", status: "done", detail: "all machine-checked smoke tests passed; 1 left for you" },
      ],
      smoke: [
        { test: "GET {BACKEND_URL}/health returns 200", ok: true, manual: false, detail: "GET returned 200" },
        { test: "Open {FRONTEND_URL}, sign up, see the dashboard", ok: false, manual: true, detail: "not run; check it by hand" },
      ],
      repairRounds: 1,
      urls: { render: "https://api.example.test", vercel: "https://web.example.test" },
    },
    events: [{ at: "02:10", kind: "rollback", message: "render rolled back" }],
    guardrails: [{ rule: "no-secrets", file: "src/config.ts" }],
    changes: ["Dropped milestone M9"],
    tokens: { used: 2000, budget: 10000 },
    secrets: [SECRET],
  };
}

describe("renderBuildReport", () => {
  it("renders the fixture night", () => {
    expect(renderBuildReport(fixture())).toMatchInlineSnapshot(`
      "# Build report: demo-app

      Night \`night-1\`. 1 of 3 milestones built, 2 services live, 3 things need you.

      ## Live URLs

      - Database (Supabase): no public URL, deployed from commit \`abc1234\`
      - Backend (Render): rolled back. the new render deploy was not healthy; rolled back, the previous deploy keeps serving
      - Frontend (Vercel): https://web.example.test, deployed from commit \`abc1234\`

      ### Smoke tests

      Checked by machine:
      - PASS: GET {BACKEND_URL}/health returns 200 (GET returned 200)

      For you to check by hand (not run):
      - Open {FRONTEND_URL}, sign up, see the dashboard

      ## Built

      ### M1 Auth: needs you
      - branch \`ml/m1\`
      - Tokens: 1,200, retries: 2
      - [ ] npm test passes

      ### M2 Dashboard: skipped
      - no commit
      - Tokens: 0, retries: 0

      ### M3 Landing page: done
      - branch \`ml/m3\`, commit \`def5678\`
      - Tokens: 800, retries: 0
      - [x] npm run build succeeds

      ## Needs you

      1. **Deploy: Backend (Render)**: the new render deploy was not healthy; rolled back, the previous deploy keeps serving What to do: The previous deploy keeps serving. Read the logs of the new deploy, fix it, then redeploy render.
      2. **M1 Auth**: tests keep failing What to do: Look at ml/m1, fix the failure, then run the milestone again.
      3. **M2 Dashboard**: skipped because M1 did not finish What to do: Finish M1 first, then run it.

      ## Guardrails

      - Rule \`no-secrets\` hit in \`src/config.ts\`

      ## Manual steps

      - [ ] Open {FRONTEND_URL}, sign up, see the dashboard
      - [ ] Deploy: Backend (Render): The previous deploy keeps serving. Read the logs of the new deploy, fix it, then redeploy render.
      - [ ] M1 Auth: Look at ml/m1, fix the failure, then run the milestone again.
      - [ ] M2 Dashboard: Finish M1 first, then run it.

      ## What went wrong

      - 02:10 rollback: render rolled back

      ## Changes during the night

      - Dropped milestone M9

      ## Tokens

      Used 2,000 of 10,000 tokens (20%).
      "
    `);
  });

  it("lists a failed milestone others depend on before a leaf", () => {
    const input = fixture();
    input.milestones.push({ id: "M4", title: "Footer", status: "needs_you", dependsOn: [], tokens: 0, retries: 0, acceptance: [], reason: "leaf broke" });
    const text = renderBuildReport(input);
    const needs = text.slice(text.indexOf("## Needs you"), text.indexOf("## Guardrails"));
    expect(needs.indexOf("M1 Auth")).toBeGreaterThan(-1);
    expect(needs.indexOf("M1 Auth")).toBeLessThan(needs.indexOf("M4 Footer"));
    expect(needs.indexOf("M1 Auth")).toBeLessThan(needs.indexOf("M2 Dashboard"));
  });

  it("never prints a known secret", () => {
    const input = fixture();
    input.events.push({ at: "03:00", kind: "wait", message: `used ${SECRET} for login` });
    input.changes.push(`key ${SECRET}`);
    const text = renderBuildReport(input);
    expect(text).not.toContain(SECRET);
    expect(text).toContain("[redacted]");
  });
});
