import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Config } from "@moonlighter/agents";
import { Ledger, postApproval } from "@moonlighter/daemon";
import { buildStageContext } from "./deploy-context.ts";
import { parsePlan } from "./plan.ts";
import { SAMPLE } from "./sample-plan.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-approval-events-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

let count = 0;
function setup(approvalWaitMinutes: number) {
  count += 1;
  const stateDir = join(root, `state-${count}`);
  const config = {
    repo: join(root, `repo-${count}`),
    stateDir,
    build: { repairRounds: 2, approveBefore: ["render"], approvalDefault: "stop", approvalWaitMinutes, maxConsecutiveFailures: 3 },
  } as unknown as Config;
  const ledger = new Ledger(join(root, `ledger-${count}.db`));
  const ctx = buildStageContext({
    config,
    plan: parsePlan(SAMPLE),
    nightId: "n1",
    branch: "moonlighter/n1/build",
    vault: {},
    ledger,
    fetch: async () => new Response("{}"),
    approvalPollMs: 5,
    log: () => undefined,
    repair: async () => false,
  });
  const approvalEvents = (): string[] =>
    ledger
      .events("n1")
      .filter((event) => event.kind.startsWith("approval"))
      .map((event) => `${event.kind}: ${event.detail}`);
  return { ctx, stateDir, ledger, approvalEvents };
}

describe("approval events in the ledger", () => {
  it("records the request and the answer so the cloud bridge can show the buttons and clear them", async () => {
    const { ctx, stateDir, ledger, approvalEvents } = setup(1);
    postApproval(stateDir, "render", "approve", "2026-01-01T00:00:00.000Z");
    expect(await ctx.approve?.("render")).toBe("approve");
    expect(approvalEvents()).toEqual(["approval-request: render", "approval-done: render approve"]);
    ledger.close();
  });

  it("records a timeout as the answer", async () => {
    const { ctx, ledger, approvalEvents } = setup(0);
    expect(await ctx.approve?.("render")).toBe("timeout");
    expect(approvalEvents()).toEqual(["approval-request: render", "approval-done: render timeout"]);
    ledger.close();
  });
});
