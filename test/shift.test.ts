import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLedger } from "../src/core/ledger.js";
import type { LogEvent } from "../src/core/log.js";
import { installShutdown } from "../src/core/shutdown.js";
import { createTally } from "../src/core/tally.js";
import {
  HEARTBEAT_MS,
  createFinalReport,
  trackRunner,
  createRunner,
  runShift,
  sleepUnlessAborted,
  type FinishedRun,
  type ShiftDeps,
  type ShiftRunner,
  type UnfinishedRun,
} from "../src/shift.js";
import { SHA, createHarness, type Harness } from "./helpers/workflowHarness.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DONE: FinishedRun = { runId: "run-1", status: "succeeded" };

type Stamped = LogEvent & { at: number };

interface Rig {
  deps: ShiftDeps;
  events: Stamped[];
  sleeps: number[];
  runner: { findUnfinished: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> };
  report: ReturnType<typeof vi.fn>;
  time: () => number;
  drain: AbortController;
}

interface RigOptions {
  shiftHours?: number;
  scanEveryMinutes?: number;
  pauseBetweenJobsSeconds?: number;
  /** Fake time a run takes. */
  runMs?: number;
  unfinished?: UnfinishedRun[];
  onStart?: () => void;
  onSleep?: (ms: number) => void;
  drain?: AbortController;
}

function rig(options: RigOptions = {}): Rig {
  let t = 0;
  const events: Stamped[] = [];
  const sleeps: number[] = [];
  const queue = [...(options.unfinished ?? [])];
  const drain = options.drain ?? new AbortController();
  const runner = {
    findUnfinished: vi.fn(() => Promise.resolve(queue.shift())),
    start: vi.fn(() => {
      options.onStart?.();
      t += options.runMs ?? 0;
      return Promise.resolve(DONE);
    }),
    resume: vi.fn(() => {
      t += options.runMs ?? 0;
      return Promise.resolve(DONE);
    }),
  };
  const report = vi.fn(() => "report reports/x.md");
  const deps: ShiftDeps = {
    config: {
      shiftHours: options.shiftHours ?? 1,
      scanEveryMinutes: options.scanEveryMinutes ?? 60,
      pauseBetweenJobsSeconds: options.pauseBetweenJobsSeconds ?? 0,
    },
    logger: { log: (event) => events.push({ ...event, at: t }) },
    runner: runner as unknown as ShiftRunner,
    drain: drain.signal,
    writeFinalReport: report,
    now: () => t,
    sleep: (ms) => {
      sleeps.push(ms);
      t += ms;
      options.onSleep?.(ms);
      return Promise.resolve();
    },
  };
  return { deps, events, sleeps, runner, report, time: () => t, drain };
}

const names = (events: readonly LogEvent[]): string[] => events.map((e) => e.event);

describe("shift supervisor: start and resume", () => {
  it("starts a new run when nothing is unfinished", async () => {
    const r = rig();
    const result = await runShift(r.deps);
    expect(r.runner.start).toHaveBeenCalledTimes(1);
    expect(r.runner.resume).not.toHaveBeenCalled();
    expect(names(r.events)).not.toContain("RESUMED");
    expect(r.events[0]).toMatchObject({ event: "SHIFT START" });
    expect(result).toEqual({ reason: "ended", runs: 1 });
  });

  it("resumes the unfinished run first, logging where it continues", async () => {
    const r = rig({
      shiftHours: 2,
      unfinished: [{ recordId: "rec-9", runId: "night-watch-1", node: "jobs", step: "superstep 3" }],
    });
    await runShift(r.deps);
    expect(r.runner.resume).toHaveBeenCalledExactlyOnceWith("rec-9");
    const resumed = r.events.find((e) => e.event === "RESUMED");
    expect(resumed?.message).toBe("night-watch-1 from jobs/superstep 3");
    // The resume happens before the first scan; the next pass finds nothing and starts a fresh run.
    expect(r.events.indexOf(resumed as Stamped)).toBe(1);
    expect(r.runner.start).toHaveBeenCalledTimes(1);
    expect(r.runner.findUnfinished.mock.invocationCallOrder[0]).toBeLessThan(r.runner.resume.mock.invocationCallOrder[0] ?? 0);
  });

  it("logs a failed run and keeps the shift going", async () => {
    const r = rig({ shiftHours: 2 });
    r.runner.start.mockRejectedValueOnce(new Error("scan exploded"));
    const result = await runShift(r.deps);
    const error = r.events.find((e) => e.event === "ERROR");
    expect(error?.message).toBe("scan exploded");
    expect(result).toEqual({ reason: "ended", runs: 2 });
  });
});

describe("shift supervisor: timing", () => {
  it("logs a heartbeat every 5 minutes while waiting for the next scan", async () => {
    const r = rig({ shiftHours: 2, scanEveryMinutes: 20 });
    await runShift(r.deps);
    const beats = r.events.filter((e) => e.event === "HEARTBEAT");
    // Each 20-minute wait has beats at +5, +10 and +15; the wait's last 5 minutes ends in the scan.
    const firstWait = beats.filter((b) => b.at <= 20 * MINUTE).map((b) => b.at);
    expect(firstWait).toEqual([5 * MINUTE, 10 * MINUTE, 15 * MINUTE]);
    expect(r.sleeps.every((ms) => ms === HEARTBEAT_MS)).toBe(true);
    expect(beats[0]?.message).toMatch(/^idle, next scan \d\d:\d\d$/);
  });

  it("shortens the last sleep so a wait never overshoots the next scan", async () => {
    const r = rig({ shiftHours: 1, scanEveryMinutes: 7 });
    await runShift(r.deps);
    expect(r.sleeps.slice(0, 2)).toEqual([HEARTBEAT_MS, 2 * MINUTE]);
  });

  it("runs once per scan and ends after shiftHours with the final report", async () => {
    const r = rig({ shiftHours: 3, scanEveryMinutes: 60 });
    const result = await runShift(r.deps);
    expect(result).toEqual({ reason: "ended", runs: 3 });
    expect(r.time()).toBe(3 * HOUR);
    expect(r.report).toHaveBeenCalledTimes(1);
    const last = r.events.at(-1);
    expect(last).toMatchObject({ event: "SHIFT END", at: 3 * HOUR });
    expect(last?.message).toContain("3 run(s)");
    expect(last?.message).toContain("report reports/x.md");
    expect(names(r.events).filter((n) => n === "SHIFT END")).toHaveLength(1);
  });

  it("ends the shift in the middle of a wait when the time is up", async () => {
    const r = rig({ shiftHours: 0.5, scanEveryMinutes: 60 });
    const result = await runShift(r.deps);
    expect(result.runs).toBe(1);
    expect(r.time()).toBe(30 * MINUTE);
    expect(r.events.some((e) => e.message?.startsWith("idle, shift ends"))).toBe(true);
  });

  it("ends right after a run that used up the shift, without waiting", async () => {
    const r = rig({ shiftHours: 1, runMs: 2 * HOUR });
    await runShift(r.deps);
    expect(r.sleeps).toEqual([]);
    expect(names(r.events)).toEqual(["SHIFT START", "SHIFT END"]);
  });

  it("measures the scan interval from the start of the run", async () => {
    const starts: number[] = [];
    const r: Rig = rig({ shiftHours: 2, scanEveryMinutes: 60, runMs: 10 * MINUTE, onStart: () => starts.push(r.time()) });
    await runShift(r.deps);
    // The second run starts at the 60-minute mark, not 70.
    expect(starts).toEqual([0, 60 * MINUTE]);
  });

  it("pauses pauseBetweenJobsSeconds between runs, and not before the end", async () => {
    const r = rig({ shiftHours: 2, scanEveryMinutes: 60, pauseBetweenJobsSeconds: 30 });
    const result = await runShift(r.deps);
    expect(result.runs).toBe(2);
    expect(r.sleeps.filter((ms) => ms === 30_000)).toHaveLength(1);
    // The second run starts at 60m30s, so its wait is cut at the 2-hour deadline: 4m30s.
    expect(r.sleeps.at(-1)).toBe(4.5 * MINUTE);
  });

  it("still ends the shift when the final report fails", async () => {
    const r = rig();
    r.report.mockImplementation(() => {
      throw new Error("disk full");
    });
    const result = await runShift(r.deps);
    expect(result.reason).toBe("ended");
    expect(r.events.some((e) => e.event === "ERROR" && e.message === "disk full")).toBe(true);
    expect(r.events.at(-1)?.message).toContain("final report failed: disk full");
  });
});

describe("shift supervisor: signals", () => {
  function signalled(options: RigOptions = {}) {
    const source = new EventEmitter();
    const exit = vi.fn<(code: number) => void>();
    const drain = new AbortController();
    const base = rig({ ...options, drain });
    const shutdown = installShutdown({ logger: base.deps.logger, source, exit });
    // The shift listens to the shutdown's drain signal, as the entry point wires it.
    const deps: ShiftDeps = { ...base.deps, drain: shutdown.drain };
    return { ...base, deps, source, exit, shutdown };
  }

  it("a first signal during a run lets it finish, then stops without SHIFT END", async () => {
    const s = signalled({ shiftHours: 5 });
    s.runner.start.mockImplementationOnce(() => {
      s.source.emit("SIGINT");
      return Promise.resolve(DONE);
    });
    const result = await runShift(s.deps);
    expect(result).toEqual({ reason: "stopped", runs: 1 });
    expect(s.exit).not.toHaveBeenCalled();
    expect(s.report).not.toHaveBeenCalled();
    expect(names(s.events)).toEqual(["SHIFT START"]);

    s.shutdown.finish();
    expect(s.events.at(-1)).toMatchObject({ event: "STOPPED", outcome: "SIGINT" });
    expect(s.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("a signal while waiting ends the wait and stops", async () => {
    const s = signalled({ shiftHours: 5 });
    let sleeps = 0;
    const advance = s.deps.sleep;
    s.deps.sleep = (ms, signal) => {
      sleeps += 1;
      if (sleeps === 2) {
        s.source.emit("SIGTERM");
      }
      return advance?.(ms, signal) ?? Promise.resolve();
    };
    const result = await runShift(s.deps);
    expect(result).toEqual({ reason: "stopped", runs: 1 });
    expect(sleeps).toBe(2);
    expect(s.runner.start).toHaveBeenCalledTimes(1);
  });

  it("a signal during the pause between runs stops before the next run", async () => {
    const s = signalled({ shiftHours: 5, scanEveryMinutes: 5, pauseBetweenJobsSeconds: 30 });
    const advance = s.deps.sleep;
    s.deps.sleep = (ms, signal) => {
      if (ms === 30_000) {
        s.source.emit("SIGINT");
      }
      return advance?.(ms, signal) ?? Promise.resolve();
    };
    const result = await runShift(s.deps);
    expect(result).toEqual({ reason: "stopped", runs: 1 });
  });

  it("a second signal forces the exit while a run is still going", async () => {
    const s = signalled({ shiftHours: 5 });
    s.runner.start.mockImplementationOnce(() => {
      s.source.emit("SIGINT");
      s.source.emit("SIGINT");
      return Promise.resolve(DONE);
    });
    await runShift(s.deps);
    expect(s.exit).toHaveBeenCalledExactlyOnceWith(130);
    expect(s.events.some((e) => e.event === "STOPPED" && e.message?.includes("second signal"))).toBe(true);
  });

  it("does not start a run when the drain was aborted before the shift began", async () => {
    const s = signalled();
    s.source.emit("SIGINT");
    const result = await runShift(s.deps);
    expect(result).toEqual({ reason: "stopped", runs: 0 });
    expect(s.runner.findUnfinished).not.toHaveBeenCalled();
  });
});

describe("sleepUnlessAborted", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits the full time when nothing aborts", async () => {
    vi.useFakeTimers();
    const done = vi.fn();
    const pending = sleepUnlessAborted(1000, new AbortController().signal).then(done);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(done).toHaveBeenCalled();
  });

  it("ends early when the signal aborts", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = sleepUnlessAborted(HOUR, controller.signal);
    controller.abort();
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns at once when the signal is already aborted", async () => {
    vi.useFakeTimers();
    await sleepUnlessAborted(HOUR, AbortSignal.abort());
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("final report", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
    dir = undefined;
  });

  it("lists the jobs finished since the shift began", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "shift-report-"));
    const ledgerFile = path.join(dir, "ledger.json");
    const reportsDir = path.join(dir, "reports");
    const ledger = loadLedger({ file: ledgerFile });
    const base = { baseSha: SHA, branch: "" };
    ledger.record({ ...base, jobId: "old@1.0.0", verdict: "safe", reason: "before the shift", finishedAt: "2020-01-01T00:00:00.000Z" });
    ledger.record({ ...base, jobId: "lodash@4.17.21", verdict: "safe", reason: "tests pass", branch: "nw/lodash", fromVersion: "4.17.20", testMs: 95_000, finishedAt: "2026-12-18T01:00:00.000Z" });
    ledger.record({ ...base, jobId: "@scope/pkg@2.0.0", verdict: "skipped", reason: "no change", finishedAt: "2026-12-18T02:00:00.000Z" });

    const startedAt = Date.parse("2026-12-18T00:00:00.000Z");
    const write = createFinalReport({ runId: "shift-test", startedAt, ledgerFile, reportsDir, now: () => startedAt + 2 * HOUR });
    const note = write();

    const file = note.replace("report ", "");
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("| lodash | 4.17.20 → 4.17.21 | nw/lodash | 1m 35s | tests pass |");
    expect(text).toContain("**1 upgrade safe to merge · 0 need review · 0 broken · 1 skipped**");
    expect(text).not.toContain("@scope/pkg"); // skipped jobs are counted, not listed
    expect(text).not.toContain("old@");
    expect(text).toContain("- Flaky tests seen: 0");
    expect(path.basename(file)).toBe("morning-2026-12-18-shift-test.md");
    expect(text).toContain("- Jobs: 1 done, 1 skipped");
    expect(text).toContain("- Shift length: 2h 0m");
    expect(text).toContain("- Resumes: not tracked");
  });

  it("reports the resumes that the supervisor counted", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "shift-report-"));
    const runner = {
      findUnfinished: vi.fn().mockResolvedValueOnce({ recordId: "rec-1", runId: "r1", node: "n", step: "superstep 2" }).mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue({ runId: "r2", status: "waiting" }),
      resume: vi.fn().mockResolvedValue({ runId: "r1", status: "succeeded" }),
    };
    const tracked = trackRunner(runner as unknown as ShiftRunner);
    expect(tracked.stats()).toEqual({ resumes: 0 });
    expect((await tracked.runner.findUnfinished())?.recordId).toBe("rec-1");
    await tracked.runner.resume("rec-1");
    expect(tracked.stats()).toEqual({ resumes: 1 });
    await tracked.runner.start();
    expect(tracked.stats()).toEqual({ resumes: 1 });

    const write = createFinalReport({ runId: "s", startedAt: Date.now(), ledgerFile: path.join(dir, "l.json"), reportsDir: path.join(dir, "r"), stats: tracked.stats });
    const text = readFileSync(write().replace("report ", ""), "utf8");
    expect(text).toContain("- Resumes: 1");
    // A run that ended `waiting` is not a job: with no job scanned, nothing is carried over.
    expect(text).toContain("- Unfinished jobs carried to the next night: 0");
  });

  it("counts only the scanned jobs that are not in the ledger as unfinished, even when the run failed", () => {
    dir = mkdtempSync(path.join(tmpdir(), "shift-report-"));
    const ledgerFile = path.join(dir, "ledger.json");
    const finishedAt = new Date(Date.now() + 1000).toISOString();
    const ledger = loadLedger({ file: ledgerFile });
    ledger.record({ jobId: "lodash@4.17.21", baseSha: SHA, verdict: "safe", reason: "tests pass", branch: "nw/lodash", finishedAt });
    ledger.record({ jobId: "express@5.1.0", baseSha: SHA, verdict: "skipped", reason: "no change", branch: "", finishedAt });
    const tally = createTally();
    tally.recordScanned(["lodash@4.17.21", "express@5.1.0", "zod@3.23.8"]);
    tally.recordScanned(["zod@3.23.8", "left-pad@1.3.0"]);
    const write = createFinalReport({ runId: "s", startedAt: Date.now() - 1000, ledgerFile, reportsDir: path.join(dir, "r"), tally });
    expect(readFileSync(write().replace("report ", ""), "utf8")).toContain("- Unfinished jobs carried to the next night: 2");

    const finished = createTally();
    finished.recordScanned(["lodash@4.17.21", "express@5.1.0"]);
    const again = createFinalReport({ runId: "s", startedAt: Date.now() - 1000, ledgerFile, reportsDir: path.join(dir, "r"), tally: finished });
    expect(readFileSync(again().replace("report ", ""), "utf8")).toContain("- Unfinished jobs carried to the next night: 0");
  });

  it("shows the reviewer's risk of a job that needs review", () => {
    dir = mkdtempSync(path.join(tmpdir(), "shift-report-"));
    const ledgerFile = path.join(dir, "ledger.json");
    const finishedAt = new Date(Date.now() + 1000).toISOString();
    loadLedger({ file: ledgerFile }).record({ jobId: "express@5.1.0", baseSha: SHA, verdict: "review", reason: "major jump", branch: "nw/express", fromVersion: "4.19.0", risk: "high", finishedAt });
    const write = createFinalReport({ runId: "s", startedAt: Date.now() - 1000, ledgerFile, reportsDir: path.join(dir, "r") });
    const text = readFileSync(write().replace("report ", ""), "utf8");
    expect(text).toContain("| Package | What changed | Risk |");
    expect(text).toContain("| express | major jump | high |");
  });

  it("puts the model calls the shift counted into the run stats", () => {
    dir = mkdtempSync(path.join(tmpdir(), "shift-report-"));
    const tally = createTally();
    for (let call = 0; call < 7; call += 1) {
      tally.recordModelCall();
    }
    const write = createFinalReport({ runId: "s", startedAt: Date.now(), ledgerFile: path.join(dir, "l.json"), reportsDir: path.join(dir, "r"), tally });
    expect(readFileSync(write().replace("report ", ""), "utf8")).toContain("- Model calls: 7");
  });
});

// Runs the whole workflow with real timers: 3-5 s alone, over the 5 s default when the machine is busy. Raised for this describe only.
describe("createRunner over the real workflow", { timeout: 30_000 }, () => {
  let harness: Harness | undefined;
  afterEach(() => {
    harness?.cleanup();
    harness = undefined;
  });

  it("finds a drained run, describes where it stopped, and resumes it to the end", async () => {
    const drain = new AbortController();
    harness = createHarness({ onTestStep: () => drain.abort() });
    const first = createRunner(harness.options({ drain: drain.signal }));
    expect(await first.findUnfinished()).toBeUndefined();

    const started = await first.start();
    expect(started.status).toBe("waiting");

    const second = createRunner(harness.options());
    const unfinished = await second.findUnfinished();
    expect(unfinished?.runId).toBe(started.runId);
    expect(unfinished?.node).not.toBe("");
    expect(unfinished?.step).toMatch(/^superstep \d+$/);

    const resumed = await second.resume(unfinished?.recordId ?? "");
    expect(resumed.status).toBe("succeeded");
    expect(await second.findUnfinished()).toBeUndefined();
  });

  it("opens its own store file when none is given", async () => {
    harness = createHarness();
    const runner = createRunner(harness.options({ store: undefined, storePath: harness.storeFile }));
    expect(await runner.findUnfinished()).toBeUndefined();
  });
});
