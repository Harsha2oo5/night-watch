import { existsSync, readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLedger } from "../src/core/ledger.js";
import { findUnfinishedRun, resumeRun, runIdOf, startRun } from "../src/workflow/run.js";
import { EXPRESS, LODASH, RUN_NAME, SHA, createHarness, type Harness } from "./helpers/workflowHarness.js";

// Runs the whole workflow with real timers: 3-5 s alone, over the 5 s default when the machine is busy. Raised for this file only.
vi.setConfig({ testTimeout: 30_000 });

let harness: Harness | undefined;

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

/** A harness whose run is asked to stop (drain) while the first job's tests run. */
function drainDuringJobs(): { harness: Harness; drain: AbortController } {
  const drain = new AbortController();
  const created = createHarness({ onTestStep: () => drain.abort() });
  return { harness: created, drain };
}

describe("night-watch workflow, resume", () => {
  it("stops after the jobs checkpoint and resumes without re-running the finished steps", async () => {
    const started = drainDuringJobs();
    harness = started.harness;
    const first = await startRun(harness.options({ drain: started.drain.signal }));

    // The run stopped cleanly after the jobs step: the jobs are done and recorded, the reporter has not run.
    expect(first.output.status).toBe("waiting");
    expect(harness.calls).toMatchObject({ scan: 1, worktree: 2, upgrade: 2, testSteps: 6 });
    expect(harness.calls.models).toEqual({ upgrader: 8, reviewer: 2, reporter: 0 });
    expect(loadLedger({ file: harness.ledgerFile }).list()).toHaveLength(2);
    expect(existsSync(harness.reportFile())).toBe(false);

    const stopped = await findUnfinishedRun(harness.store);
    expect(stopped?.id).toBe(first.recordId);
    expect(stopped?.run.checkpoints.length).toBeGreaterThan(0);

    const callsBefore = JSON.parse(JSON.stringify(harness.calls)) as typeof harness.calls;
    const resumed = await resumeRun(first.recordId, harness.options());

    // The run completed under the same name and record; only the reporter's turns were added.
    expect(resumed.output.status).toBe("succeeded");
    expect(resumed.runId).toBe(RUN_NAME);
    expect(resumed.recordId).toBe(first.recordId);
    expect(harness.calls).toMatchObject({
      scan: callsBefore.scan,
      worktree: callsBefore.worktree,
      upgrade: callsBefore.upgrade,
      changelog: callsBefore.changelog,
      testSteps: callsBefore.testSteps,
    });
    expect(harness.calls.models).toEqual({ upgrader: 8, reviewer: 2, reporter: 2 });

    // The report was written from the verdicts the first part of the run recorded, and nothing is left to resume.
    const ledger = loadLedger({ file: harness.ledgerFile });
    expect(ledger.get(EXPRESS, SHA)?.verdict).toBe("review");
    expect(ledger.get(LODASH, SHA)?.verdict).toBe("safe");
    const report = readFileSync(harness.reportFile(), "utf8");
    expect(report).toContain("## Safe to merge (1)");
    expect(report).toContain("## Needs review (1)");
    expect(await findUnfinishedRun(harness.store)).toBeUndefined();
    expect((await harness.store.get(first.recordId))?.run.status).toBe("succeeded");
  });

  it("logs the resume and the steps it ran, and none of the finished ones", async () => {
    const started = drainDuringJobs();
    harness = started.harness;
    const first = await startRun(harness.options({ drain: started.drain.signal }));
    const lines = readFileSync(first.logPath, "utf8").split("\n");
    const before = lines.length;

    await resumeRun(first.recordId, harness.options());
    const added = readFileSync(first.logPath, "utf8").split("\n").slice(before - 1).join("\n");

    expect(added).toMatch(/WORKFLOW\s+RESUMED\s+night-watch from superstep \d+ of /);
    expect(added).toMatch(/REPORTER\s+STEP START\s+reporter\s+agent/);
    expect(added).toMatch(/OUTPUT\s+STEP START\s+output\s+output/);
    expect(added).not.toMatch(/SCOUT|UPGRADER|TESTER|REVIEWER/);
  });

  it("resumes a run the store kept without metadata under its own run id and appends to its log", async () => {
    const started = drainDuringJobs();
    harness = started.harness;
    const first = await startRun(harness.options({ drain: started.drain.signal }));

    // A killed run leaves only the records the checkpoint saver appended: no `metadata`, so no `runId` there.
    const stored = await harness.store.get(first.recordId);
    expect(stored).toBeDefined();
    if (stored === undefined) {
      return;
    }
    await harness.store.save({ workflow: stored.workflow, input: stored.input, run: stored.run, createdAt: stored.createdAt });
    const bare = await harness.store.get(first.recordId);
    expect(bare?.metadata?.runId).toBeUndefined();
    expect(bare === undefined ? undefined : runIdOf(bare)).toBe(RUN_NAME);

    const logBefore = readFileSync(first.logPath, "utf8");
    const jsonlBefore = readFileSync(first.logPath.replace(/\.log$/, ".jsonl"), "utf8");
    const resumed = await resumeRun(first.recordId, harness.options({ runId: undefined }));

    expect(resumed.runId).toBe(RUN_NAME);
    expect(resumed.logPath).toBe(first.logPath);
    expect(readdirSync(harness.logDir).sort()).toEqual([`${RUN_NAME}.jsonl`, `${RUN_NAME}.log`]);
    const logAfter = readFileSync(first.logPath, "utf8");
    const jsonlAfter = readFileSync(first.logPath.replace(/\.log$/, ".jsonl"), "utf8");
    expect(logAfter.startsWith(logBefore)).toBe(true);
    expect(logAfter.length).toBeGreaterThan(logBefore.length);
    expect(jsonlAfter.startsWith(jsonlBefore)).toBe(true);
    expect(logAfter.slice(logBefore.length)).toMatch(/WORKFLOW\s+RESUMED/);
  });

  it("names a stored run by its input, then its metadata, then its record id", async () => {
    harness = createHarness();
    const done = await startRun(harness.options());
    const record = await harness.store.get(done.recordId);
    expect(record).toBeDefined();
    if (record === undefined) {
      return;
    }
    const withInput = { ...record, input: { ...record.input, input: { runId: "from-input" } }, metadata: { runId: "from-meta" } };
    expect(runIdOf(withInput)).toBe("from-input");
    expect(runIdOf({ ...withInput, input: { ...record.input, input: "text" } })).toBe("from-meta");
    expect(runIdOf({ ...withInput, input: { ...record.input, input: null }, metadata: {} })).toBe(record.id);
  });

  it("resumes from a store file opened again, as a new process would", async () => {
    const started = drainDuringJobs();
    harness = started.harness;
    const first = await startRun(harness.options({ drain: started.drain.signal }));

    // A new process would open the store file again: the stored checkpoints are enough to continue.
    const reopened = await resumeRun(first.recordId, harness.options({ store: undefined, storePath: harness.storeFile }));
    expect(reopened.output.status).toBe("succeeded");
    expect(harness.calls.scan).toBe(1);
  });

  it("refuses to resume a run that is not in the store", async () => {
    harness = createHarness();
    await expect(resumeRun("no-such-run", harness.options())).rejects.toThrow(/No stored run "no-such-run"/);
  });

  it("refuses to resume a run that already succeeded", async () => {
    harness = createHarness();
    const done = await startRun(harness.options());
    expect(done.output.status).toBe("succeeded");
    await expect(resumeRun(done.recordId, harness.options())).rejects.toThrow(/already succeeded/);
  });
});
