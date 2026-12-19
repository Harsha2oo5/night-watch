import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLedger } from "../src/core/ledger.js";
import { startRun } from "../src/workflow/run.js";
import { EXPRESS, LODASH, RUN_NAME, SHA, createHarness, type Harness } from "./helpers/workflowHarness.js";

// Runs the whole workflow with real timers: 3-5 s alone, over the 5 s default when the machine is busy. Raised for this file only.
vi.setConfig({ testTimeout: 30_000 });

let harness: Harness | undefined;

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

describe("night-watch workflow, end to end", () => {
  it("scans, upgrades, tests and reviews every job, then writes the report", async () => {
    harness = createHarness();
    const result = await startRun(harness.options());

    expect(result.output.status).toBe("succeeded");
    expect(result.runId).toBe(RUN_NAME);

    // Every tool ran once per job (the scan once); the model was called for each agent turn.
    expect(harness.calls).toMatchObject({ scan: 1, worktree: 2, upgrade: 2, changelog: 2, testSteps: 6 });
    expect(harness.calls.models).toEqual({ upgrader: 8, reviewer: 2, reporter: 2 });

    // The ledger holds the verdict of each job: the fake reviewer said "safe" for both, the rules raised the major jump.
    const ledger = loadLedger({ file: harness.ledgerFile });
    expect(ledger.list().map((entry) => [entry.jobId, entry.verdict, entry.baseSha])).toEqual(
      expect.arrayContaining([
        [EXPRESS, "review", SHA],
        [LODASH, "safe", SHA],
      ]),
    );
    expect(ledger.list()).toHaveLength(2);
    expect(ledger.get(EXPRESS, SHA)?.branch).toBe("night-watch/express-5.1.0");

    // The report was written from the ledger.
    expect(existsSync(harness.reportFile())).toBe(true);
    const report = readFileSync(harness.reportFile(), "utf8");
    expect(report).toContain(`Run: \`${RUN_NAME}\``);
    expect(report).toContain("## Safe to merge (1)");
    expect(report).toContain("## Needs review (1)");
    expect(report).toMatch(/\*\*express\*\*.*5\.1\.0/);
    expect(report).toMatch(/\*\*lodash\*\*.*4\.17\.21/);

    // The run log tells the story: start, handoffs, each step, the enforced verdict, no errors.
    const log = readFileSync(result.logPath, "utf8");
    expect(log).toContain("RUN START");
    expect(log).toMatch(/WORKFLOW\s+HANDOFF\s+-> any-jobs/);
    expect(log).toMatch(/WORKFLOW\s+HANDOFF\s+-> reporter/);
    expect(log).toMatch(/TESTER\s+STEP START\s+jobs\/tester\s+tool/);
    expect(log).toMatch(/REVIEWER\s+express@5\.1\.0\s+verdict\s+REVIEW\s+model verdict safe is less strict than the rules/);
    expect(log).toMatch(/REVIEWER\s+lodash@4\.17\.21\s+verdict\s+SAFE/);
    expect(log).toMatch(/REPORTER\s+reporter\s+OK/);
    expect(log).not.toMatch(/\bERROR\b/);
  });

  it("goes straight to the reporter when the scan finds no jobs", async () => {
    harness = createHarness({ outdated: {} });
    const result = await startRun(harness.options());

    expect(result.output.status).toBe("succeeded");
    expect(harness.calls).toMatchObject({ scan: 1, worktree: 0, upgrade: 0, testSteps: 0 });
    expect(harness.calls.models).toEqual({ upgrader: 0, reviewer: 0, reporter: 2 });
    expect(loadLedger({ file: harness.ledgerFile }).list()).toEqual([]);
    expect(readFileSync(harness.reportFile(), "utf8")).toContain("No upgrade jobs ran in this run.");
  });

  it("does not run a job again that the ledger already holds for the same commit", async () => {
    harness = createHarness();
    await startRun(harness.options());
    const second = await startRun(harness.options({ runId: "night-watch-e2e-2" }));

    expect(second.output.status).toBe("succeeded");
    expect(harness.calls).toMatchObject({ scan: 2, worktree: 2, upgrade: 2, testSteps: 6 });
  });
});
