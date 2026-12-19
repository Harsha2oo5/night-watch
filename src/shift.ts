// Shift supervisor (`npm run shift`): runs the night-watch workflow for shiftHours.
// It resumes an unfinished run before it scans, waits between scans with a heartbeat every
// 5 minutes, writes the final report when the shift ends, and stops cleanly on a signal.
// Time is injectable (clock and sleep), so tests run instantly.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FileWorkflowRunStore, workflowRunCheckpoint, type WorkflowRunRecord } from "@future-agi/omega-core";
import { loadConfig, type NightWatchConfig } from "./core/config.js";
import { shortError } from "./core/errorText.js";
import { loadLedger, type Ledger, type LedgerEntry } from "./core/ledger.js";
import { createRunLogger, type RunLogger } from "./core/log.js";
import { openTeamMemory, type TeamMemory } from "./core/memory.js";
import { installShutdown } from "./core/shutdown.js";
import { createTally, type ShiftTally } from "./core/tally.js";
import { writeMorningReport, type ReportJob } from "./tools/report.js";
import { removeStaleSandboxes, setSandboxExtraCaCertPath } from "./tools/sandbox.js";
import {
  DEFAULT_STORE_FILE,
  findUnfinishedRun,
  resumeRun,
  startRun,
  type RunOptions,
} from "./workflow/run.js";

export const HEARTBEAT_MS = 5 * 60_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** A stored run that stopped before it finished, described for the log. */
export interface UnfinishedRun {
  /** Id of the run's record in the store. */
  recordId: string;
  /** Name of the run in logs. */
  runId: string;
  node: string;
  step: string;
}

export interface FinishedRun {
  runId: string;
  status: string;
}

/** What the supervisor needs from the workflow; tests replace it. */
export interface ShiftRunner {
  findUnfinished(): Promise<UnfinishedRun | undefined>;
  start(): Promise<FinishedRun>;
  resume(recordId: string): Promise<FinishedRun>;
}

export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

export interface ShiftDeps {
  config: Pick<NightWatchConfig, "shiftHours" | "scanEveryMinutes" | "pauseBetweenJobsSeconds">;
  logger: Pick<RunLogger, "log">;
  runner: ShiftRunner;
  /** Aborted by the first shutdown signal. */
  drain: AbortSignal;
  /** Writes the final report at the end of the shift; returns a note for the SHIFT END line. */
  writeFinalReport: () => string | Promise<string>;
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number;
  /** Defaults to a timer that ends early when `signal` aborts. */
  sleep?: Sleep;
}

export interface ShiftResult {
  /** `ended`: shiftHours passed. `stopped`: a signal drained the shift early. */
  reason: "ended" | "stopped";
  runs: number;
}

/** Waits `ms`, or less when `signal` aborts. */
export function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clock(ms: number): string {
  const date = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** Starts a new run, or continues the unfinished one: the supervisor resumes before it scans. */
async function runOnce(deps: ShiftDeps): Promise<void> {
  const { runner, logger } = deps;
  try {
    const unfinished = await runner.findUnfinished();
    if (unfinished === undefined) {
      await runner.start();
      return;
    }
    logger.log({ event: "RESUMED", message: `${unfinished.runId} from ${unfinished.node}/${unfinished.step}` });
    await runner.resume(unfinished.recordId);
  } catch (error) {
    // A failed run must not end the shift: it is logged and the next scan tries again.
    logger.log({ event: "ERROR", outcome: "RUN FAILED", message: shortError(messageOf(error)) });
  }
}

interface Waiting {
  deps: ShiftDeps;
  now: () => number;
  sleep: Sleep;
}

/** Sleeps until `until`, logging a HEARTBEAT after every full 5 minutes. False when a signal cut the wait short. */
async function idleUntil(w: Waiting, until: number, next: string): Promise<boolean> {
  while (w.now() < until) {
    await w.sleep(Math.min(HEARTBEAT_MS, until - w.now()), w.deps.drain);
    if (w.deps.drain.aborted) {
      return false;
    }
    if (w.now() < until) {
      w.deps.logger.log({ event: "HEARTBEAT", message: `idle, ${next}` });
    }
  }
  return true;
}

/** Waits for the next scan (or the end of the shift), then pauses between runs. False when a signal stopped it. */
async function waitForNextScan(w: Waiting, scanAt: number, deadline: number): Promise<boolean> {
  const { config } = w.deps;
  const next = scanAt <= deadline ? `next scan ${clock(scanAt)}` : `shift ends ${clock(deadline)}`;
  if (!(await idleUntil(w, Math.min(scanAt, deadline), next))) {
    return false;
  }
  if (w.now() >= deadline || config.pauseBetweenJobsSeconds === 0) {
    return true;
  }
  await w.sleep(config.pauseBetweenJobsSeconds * 1000, w.deps.drain);
  return !w.deps.drain.aborted;
}

export async function runShift(deps: ShiftDeps): Promise<ShiftResult> {
  const { config, logger, drain } = deps;
  const waiting: Waiting = { deps, now: deps.now ?? Date.now, sleep: deps.sleep ?? sleepUnlessAborted };
  const deadline = waiting.now() + config.shiftHours * HOUR_MS;
  logger.log({
    event: "SHIFT START",
    message: `${config.shiftHours}h shift, scan every ${config.scanEveryMinutes} min`,
  });

  let runs = 0;
  while (!drain.aborted) {
    const startedAt = waiting.now();
    await runOnce(deps);
    runs += 1;
    if (drain.aborted) {
      break;
    }
    if (waiting.now() >= deadline) {
      return finishShift(deps, runs);
    }
    if (!(await waitForNextScan(waiting, startedAt + config.scanEveryMinutes * MINUTE_MS, deadline))) {
      break;
    }
    if (waiting.now() >= deadline) {
      return finishShift(deps, runs);
    }
  }
  return { reason: "stopped", runs };
}

async function finishShift(deps: ShiftDeps, runs: number): Promise<ShiftResult> {
  let note: string;
  try {
    note = await deps.writeFinalReport();
  } catch (error) {
    note = `final report failed: ${shortError(messageOf(error))}`;
    deps.logger.log({ event: "ERROR", agent: "reporter", outcome: "FAILED", message: shortError(messageOf(error)) });
  }
  deps.logger.log({ event: "SHIFT END", message: `${runs} run(s); ${note}` });
  return { reason: "ended", runs };
}

// ---------------------------------------------------------------------------------------------
// Wiring to the real workflow, the ledger and the report.
// ---------------------------------------------------------------------------------------------

function describeUnfinished(record: WorkflowRunRecord): UnfinishedRun {
  const checkpoint = workflowRunCheckpoint(record, "latest");
  const stored = record.metadata?.runId;
  return {
    recordId: record.id,
    runId: typeof stored === "string" ? stored : record.id,
    node: checkpoint.nextNodeIds.join("+") || "start",
    step: `superstep ${checkpoint.superstep + 1}`,
  };
}

/** The supervisor's view of the workflow runner, over one run store. */
export function createRunner(options: RunOptions): ShiftRunner {
  const store = options.store ?? new FileWorkflowRunStore(options.storePath ?? DEFAULT_STORE_FILE);
  const shared: RunOptions = { ...options, store };
  return {
    async findUnfinished() {
      const record = await findUnfinishedRun(store);
      return record === undefined ? undefined : describeUnfinished(record);
    },
    async start() {
      const result = await startRun(shared);
      return { runId: result.runId, status: result.output.status };
    },
    async resume(recordId) {
      const result = await resumeRun(recordId, shared);
      return { runId: result.runId, status: result.output.status };
    },
  };
}

export interface FinalReportOptions {
  /** Name of the shift in the report file. */
  runId: string;
  /** Start of the shift, ms since the epoch: only jobs finished since then are listed. */
  startedAt: number;
  ledgerFile?: string;
  reportsDir?: string;
  now?: () => number;
  /** The team memory of the shift: its notes become the report's "What the team remembered" section. */
  memory?: Pick<TeamMemory, "notes">;
  /** What the supervisor counted during the shift: how often it resumed a run. */
  stats?: () => ShiftStats;
  /** What the runs of the shift counted: model calls, and the jobs found (those not in the ledger are unfinished). */
  tally?: Pick<ShiftTally, "modelCalls" | "scanned">;
}

export interface ShiftStats {
  resumes: number;
}

/** Wraps a runner so the shift can report how often it resumed a run. */
export function trackRunner(runner: ShiftRunner): { runner: ShiftRunner; stats: () => ShiftStats } {
  let resumes = 0;
  return {
    runner: {
      findUnfinished: () => runner.findUnfinished(),
      start: () => runner.start(),
      resume: (recordId) => {
        resumes += 1;
        return runner.resume(recordId);
      },
    },
    stats: () => ({ resumes }),
  };
}

/** Jobs a scan found that are not in the ledger: they were not finished and are tried again next night. */
function unfinishedJobs(scanned: ReadonlySet<string>, ledger: Pick<Ledger, "list">): number {
  const recorded = new Set(ledger.list().map((entry) => entry.jobId));
  return [...scanned].filter((jobId) => !recorded.has(jobId)).length;
}

function reportJobOf(entry: LedgerEntry): ReportJob {
  const at = entry.jobId.lastIndexOf("@");
  return {
    package: at > 0 ? entry.jobId.slice(0, at) : entry.jobId,
    from: entry.fromVersion ?? "-",
    to: at > 0 ? entry.jobId.slice(at + 1) : "",
    verdict: entry.verdict,
    reason: entry.reason,
    branch: entry.branch,
    ...(entry.securityFix === true ? { securityFix: true } : {}),
    ...(entry.testMs === undefined ? {} : { testMs: entry.testMs }),
    ...(entry.risk === undefined ? {} : { risk: entry.risk }),
  };
}

/** Writes reports/morning-<date>.md for the whole shift from the ledger; returns the note for SHIFT END. */
export function createFinalReport(options: FinalReportOptions): () => string {
  const now = options.now ?? Date.now;
  const { memory, stats } = options;
  return () => {
    const ledger = loadLedger(options.ledgerFile === undefined ? {} : { file: options.ledgerFile });
    const since = new Date(options.startedAt).toISOString();
    const jobs = ledger
      .list()
      .filter((entry) => entry.finishedAt >= since)
      .map(reportJobOf);
    const skipped = jobs.filter((job) => job.verdict === "skipped").length;
    const counted = stats?.() ?? { resumes: undefined };
    const result = writeMorningReport(
      {
        runId: options.runId,
        date: new Date(now()).toISOString().slice(0, 10),
        jobs,
        summary: {
          jobsDone: jobs.length - skipped,
          unfinished: options.tally === undefined ? 0 : unfinishedJobs(options.tally.scanned, ledger),
          skipped,
          durationMs: now() - options.startedAt,
          ...(counted.resumes === undefined ? {} : { resumes: counted.resumes }),
          ...(options.tally === undefined ? {} : { modelCalls: options.tally.modelCalls }),
        },
      },
      {
        ...(options.reportsDir === undefined ? {} : { reportsDir: options.reportsDir }),
        ...(memory === undefined ? {} : { memories: () => memory.notes() }),
      },
    );
    return `report ${result.path}`;
  };
}

function shiftRunId(now: Date = new Date()): string {
  return `shift-${now.toISOString().replaceAll(/\D/g, "").slice(0, 14)}`;
}

async function main(): Promise<void> {
  const config = loadConfig();
  setSandboxExtraCaCertPath(config.sandbox.extraCaCertPath);
  const runId = shiftRunId();
  const logger = createRunLogger({ runId });
  const shutdown = installShutdown({ logger });
  // Before any run starts or resumes: a hard kill can leave a container running on a worktree.
  await removeStaleSandboxes({ logger });
  const memory = openTeamMemory();
  const tally = createTally();
  const tracked = trackRunner(createRunner({ config, drain: shutdown.drain, memory, tally }));
  console.log(`night-watch shift: logging to ${logger.logPath} (Ctrl+C stops safely)`);
  const result = await runShift({
    config,
    logger,
    drain: shutdown.drain,
    runner: tracked.runner,
    writeFinalReport: createFinalReport({ runId, startedAt: Date.now(), memory, stats: tracked.stats, tally }),
  });
  if (result.reason === "stopped") {
    shutdown.finish();
  } else {
    shutdown.dispose();
  }
}

/** True when this file is the program being run, not a module a test imports. */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isEntryPoint()) {
  main().catch((error: unknown) => {
    process.stderr.write(`night-watch shift failed: ${messageOf(error)}\n`);
    process.exitCode = 1;
  });
}
