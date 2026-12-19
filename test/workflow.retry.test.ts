import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLedger } from "../src/core/ledger.js";
import { createTally, type ShiftTally } from "../src/core/tally.js";
import { createFinalReport } from "../src/shift.js";
import { startRun, type RunOptions } from "../src/workflow/run.js";
import { createHarness, type Harness } from "./helpers/workflowHarness.js";

// Runs the whole workflow with real timers: 3-5 s alone, over the 5 s default when the machine is busy.
vi.setConfig({ testTimeout: 30_000 });

// What Groq sent in the first dry run: a tokens-per-minute 429 with the wait in the message.
const GROQ_429 =
  '429 {"error":{"message":"Rate limit reached for model `openai/gpt-oss-120b` in organization `org_01abcdefghijklmnop` ' +
  'on tokens per minute (TPM): Limit 8000, Used 7000, Requested 2000. Please try again in 23.9625s.","type":"tokens"}}';

function groq429(): Error {
  return Object.assign(new Error(GROQ_429), { status: 429 });
}

function fakeClock() {
  const clock = {
    time: 1_000_000,
    waits: [] as number[],
    now: () => clock.time,
    sleep(ms: number): Promise<void> {
      clock.waits.push(ms);
      clock.time += ms;
      return Promise.resolve();
    },
  };
  return clock;
}

/** Run options in which the first `times` model calls of `agentId` (on any model) answer with a 429. */
function rateLimited(harness: Harness, agentId: string, times: number) {
  const base = harness.options().createProvider;
  if (base === undefined) {
    throw new Error("the harness has no provider factory");
  }
  const clock = fakeClock();
  let failures = 0;
  const extra: Partial<RunOptions> = {
    modelCall: { clock, random: () => 0 },
    createProvider: (modelId, options) => {
      const inner = base(modelId, options);
      return {
        ...inner,
        generate: (request) => {
          if (request.agent.id === agentId && failures < times) {
            failures += 1;
            return Promise.reject(groq429());
          }
          return inner.generate(request);
        },
      };
    },
  };
  return { extra, clock };
}

/** The "Unfinished jobs" figure of the shift's morning report, written from the ledger and the tally of the run. */
function unfinishedStat(run: Harness, tally: ShiftTally): string {
  const write = createFinalReport({ runId: "shift-retry", startedAt: 0, ledgerFile: run.ledgerFile, reportsDir: run.reportsDir, tally });
  const text = readFileSync(write().replace("report ", ""), "utf8");
  return /Unfinished jobs carried to the next night: (\d+)/.exec(text)?.[1] ?? "missing";
}

let harness: Harness | undefined;

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

describe("model calls of the agents in a real run", () => {
  it("retries a 429 on the reviewer and still finishes every job", async () => {
    harness = createHarness();
    const { extra, clock } = rateLimited(harness, "night-watch-reviewer", 1);
    const tally = createTally();
    const result = await startRun(harness.options({ ...extra, tally }));
    expect([...tally.scanned].sort()).toEqual(["express@5.1.0", "lodash@4.17.21"]);

    expect(result.output.status).toBe("succeeded");
    expect(clock.waits).toEqual([23_963]);
    expect(harness.calls.models.reviewer).toBe(2);
    // Every attempt counts, the rate-limited one too.
    const answered = Object.values(harness.calls.models).reduce((sum, calls) => sum + calls, 0);
    expect(tally.modelCalls).toBe(answered + 1);
    expect(loadLedger({ file: harness.ledgerFile }).list()).toHaveLength(2);
    const log = readFileSync(result.logPath, "utf8");
    expect(log).toMatch(/REVIEWER\s+ERROR\s+\S+\s+model call\s+RATE-LIMITED \(429\)/);
    expect(log).not.toMatch(/UNFINISHED|FAILED/);
  });

  it("leaves the jobs unfinished, not failed, when the reviewer stays rate-limited", async () => {
    harness = createHarness();
    const { extra } = rateLimited(harness, "night-watch-reviewer", Number.POSITIVE_INFINITY);
    const tally = createTally();
    const result = await startRun(harness.options({ ...extra, tally }));

    expect(result.output.status).toBe("succeeded");
    expect(harness.calls.models.reviewer).toBe(0);
    expect(loadLedger({ file: harness.ledgerFile }).list()).toEqual([]);
    expect(unfinishedStat(harness, tally)).toBe("2");
    const log = readFileSync(result.logPath, "utf8");
    expect(log).toMatch(/REVIEWER\s+\S+\s+verdict\s+UNFINISHED/);
    expect(log).not.toContain("FAILED");
  });

  it("leaves a job unfinished when its upgrader stays rate-limited, and does not ask the reviewer", async () => {
    harness = createHarness();
    const { extra } = rateLimited(harness, "night-watch-upgrader", Number.POSITIVE_INFINITY);
    const result = await startRun(harness.options(extra));

    expect(result.output.status).toBe("succeeded");
    expect(harness.calls.models).toEqual({ upgrader: 0, reviewer: 0, reporter: 2 });
    expect(loadLedger({ file: harness.ledgerFile }).list()).toEqual([]);
  });

  it("finishes the run, with every job in the ledger, when the reporter stays rate-limited", async () => {
    harness = createHarness();
    const { extra } = rateLimited(harness, "night-watch-reporter", Number.POSITIVE_INFINITY);
    const tally = createTally();
    const result = await startRun(harness.options({ ...extra, tally }));

    expect(result.output.status).toBe("succeeded");
    expect(loadLedger({ file: harness.ledgerFile }).list()).toHaveLength(2);
    // Every job finished: only the reporter step was left undone, and that is not a job.
    expect(unfinishedStat(harness, tally)).toBe("0");
    expect(existsSync(harness.reportFile())).toBe(false);
    const log = readFileSync(result.logPath, "utf8");
    expect(log).toMatch(/REPORTER\s+ERROR\s+model call\s+UNFINISHED/);
    expect(log).not.toContain("FAILED");
  });
});
