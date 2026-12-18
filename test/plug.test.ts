import { readFileSync } from "node:fs";
import { FileWorkflowRunStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { loadLedger } from "../src/core/ledger.js";
import { findUnfinishedRun, resumeRun, startRun } from "../src/workflow/run.js";
import { SHA, createHarness, type Harness } from "./helpers/workflowHarness.js";

let harness: Harness | undefined;

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

/** Three patch upgrades, so the fixture has three jobs. */
const THREE_JOBS = {
  express: { current: "4.19.0", wanted: "4.21.2", latest: "4.21.2" },
  lodash: { current: "4.17.20", wanted: "4.17.21", latest: "4.17.21" },
  zod: { current: "3.23.0", wanted: "3.23.8", latest: "3.23.8" },
};

/** The first of the three tester steps of the second job: install, build, test. */
const SECOND_JOB_FIRST_STEP = 4;

/** Never settles: the process is "killed" while this call is running. */
function neverReturns(): Promise<void> {
  return new Promise<void>(() => undefined);
}

function jobsOf(events: readonly string[], kind: string): string[] {
  return events.filter((event) => event.startsWith(`${kind}:`)).map((event) => event.slice(kind.length + 1));
}

describe("pull the plug", () => {
  it("resumes after a hard kill during job 2's tests: job 1 is not redone, job 3 runs once", async () => {
    harness = createHarness({
      outdated: THREE_JOBS,
      onTestStep: (calls) => (calls.testSteps === SECOND_JOB_FIRST_STEP ? neverReturns() : undefined),
    });

    // First process: the run starts and never comes back. Nothing drains it, nothing finishes it.
    // Only what the store and the ledger hold on disk at this moment survives.
    void startRun(harness.options());
    await waitFor(() => harness!.calls.testSteps === SECOND_JOB_FIRST_STEP);

    const before = [...harness.calls.events];
    const [first, second] = jobsOf(before, "upgrade");
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(before.filter((event) => event.endsWith(`:${first}`))).toEqual([
      `worktree:${first}`,
      `upgrade:${first}`,
      `reset:${first}`,
      `test:${first}`,
      `test:${first}`,
      `test:${first}`,
    ]);
    expect(before.at(-1)).toBe(`test:${second}`);
    expect(loadLedger({ file: harness.ledgerFile }).list().map((entry) => entry.jobId)).toEqual([first]);

    // Second process: a fresh store opened on the same file finds the unfinished run and continues it.
    const reopened = harness.options({ store: undefined, storePath: harness.storeFile });
    const stopped = await findUnfinishedRun(openStore(harness));
    expect(stopped).toBeDefined();
    const result = await resumeRun(stopped!.id, reopened);
    expect(result.output.status).toBe("succeeded");

    const after = harness.calls.events.slice(before.length);
    const third = jobsOf(harness.calls.events, "upgrade").find((job) => job !== first && job !== second);
    expect(third).toBeDefined();

    // Job 1 is not redone: no worktree, upgrade or tests for it after the restart.
    expect(after.filter((event) => event.endsWith(`:${first}`))).toEqual([]);
    expect(harness.calls.events.filter((event) => event === `upgrade:${first}`)).toHaveLength(1);
    expect(harness.calls.events.filter((event) => event === `test:${first}`)).toHaveLength(3);

    // Job 2 restarts from its test step: the worktree is reset first, then install, build and test run in full.
    // Its upgrade is already checkpointed, so the upgrader does not run again.
    expect(after.filter((event) => event.endsWith(`:${second}`))).toEqual([
      `reset:${second}`,
      `test:${second}`,
      `test:${second}`,
      `test:${second}`,
    ]);

    // Job 3 runs exactly once.
    expect(harness.calls.events.filter((event) => event.endsWith(`:${third}`))).toEqual([
      `worktree:${third}`,
      `upgrade:${third}`,
      `reset:${third}`,
      `test:${third}`,
      `test:${third}`,
      `test:${third}`,
    ]);

    // All three jobs have a verdict, and the log says the run was resumed.
    const ledger = loadLedger({ file: harness.ledgerFile });
    expect(ledger.list().map((entry) => entry.jobId).sort()).toEqual([first, second, third].sort());
    expect(ledger.get(first!, SHA)).toBeDefined();
    expect(readFileSync(result.logPath, "utf8")).toMatch(/RESUMED/);
    expect(await findUnfinishedRun(openStore(harness))).toBeUndefined();
  });
});

/** The run store file opened again, as a new process would open it. */
function openStore(h: Harness): Harness["store"] {
  return new FileWorkflowRunStore(h.storeFile) as Harness["store"];
}

async function waitFor(done: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for the run to reach the kill point");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
