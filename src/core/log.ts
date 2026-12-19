// Run log: one readable line per event in runs/<run-id>.log, and the same event as
// JSON in runs/<run-id>.jsonl. Every field passes through redact() before it is written.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { redact } from "./redact.js";

export const EVENT_TYPES = [
  "SHIFT START",
  "RUN START",
  "STEP START",
  "STEP END",
  "HANDOFF",
  "RESUMED",
  "STOPPED",
  "HEARTBEAT",
  "WARN",
  "ERROR",
  "SHIFT END",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface LogEvent {
  event: EventType;
  /** Defaults to "supervisor". */
  agent?: string;
  job?: string;
  step?: string;
  outcome?: string;
  durationMs?: number;
  message?: string;
}

export interface RunLogger {
  readonly runId: string;
  readonly logPath: string;
  readonly jsonlPath: string;
  log(event: LogEvent): void;
}

export interface RunLoggerOptions {
  runId: string;
  /** Folder for the log files. Defaults to `runs`. */
  dir?: string;
  /** Clock, replaceable in tests. */
  now?: () => Date;
}

const DEFAULT_AGENT = "supervisor";
const AGENT_COLUMN_WIDTH = 8;
const RUN_ID = /^\w[\w.-]*$/;

/** Formats a duration as `850ms`, `45s`, `2m14s` or `1h02m05s`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.floor(ms)}ms`;
  }
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const two = (n: number): string => String(n).padStart(2, "0");
  if (hours > 0) {
    return `${hours}h${two(minutes)}m${two(seconds)}s`;
  }
  return minutes > 0 ? `${minutes}m${two(seconds)}s` : `${seconds}s`;
}

function validDuration(ms: number | undefined): ms is number {
  return ms !== undefined && Number.isFinite(ms) && ms >= 0;
}

/** `2026-12-20T23:04:11Z`: ISO time without milliseconds. */
function timestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function oneLine(text: string): string {
  return redact(text).replaceAll(/[\r\n]+/g, " ");
}

function textLine(ts: string, e: LogEvent): string {
  const agent = oneLine(e.agent ?? DEFAULT_AGENT).toUpperCase();
  // A finished step reads `TESTER  express@5.1.0  testing  PASS  2m14s`; other events name themselves.
  const parts: string[] = e.event === "STEP END" ? [] : [e.event];
  for (const field of [e.job, e.step, e.outcome]) {
    if (field !== undefined) {
      parts.push(oneLine(field));
    }
  }
  if (validDuration(e.durationMs)) {
    parts.push(formatDuration(e.durationMs));
  }
  if (e.message !== undefined) {
    parts.push(oneLine(e.message));
  }
  return `${ts}  ${agent.padEnd(AGENT_COLUMN_WIDTH)}  ${parts.join("  ")}`.trimEnd();
}

function jsonRecord(ts: string, e: LogEvent): Record<string, string | number> {
  const record: Record<string, string | number> = {
    ts,
    event: e.event,
    agent: redact(e.agent ?? DEFAULT_AGENT),
  };
  for (const key of ["job", "step", "outcome", "message"] as const) {
    const value = e[key];
    if (value !== undefined) {
      record[key] = redact(value);
    }
  }
  if (validDuration(e.durationMs)) {
    record.durationMs = Math.floor(e.durationMs);
  }
  return record;
}

/** Opens (or continues) the log files for one run. Appends only; nothing is rewritten. */
export function createRunLogger(options: RunLoggerOptions): RunLogger {
  const { runId, dir = "runs", now = () => new Date() } = options;
  if (!RUN_ID.test(runId)) {
    throw new Error(`Invalid run id ${JSON.stringify(runId)}: use letters, digits, "_", "-" and "."`);
  }
  mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, `${runId}.log`);
  const jsonlPath = path.join(dir, `${runId}.jsonl`);

  return {
    runId,
    logPath,
    jsonlPath,
    log(event: LogEvent): void {
      const ts = timestamp(now());
      appendFileSync(logPath, `${textLine(ts, event)}\n`, "utf8");
      appendFileSync(jsonlPath, `${JSON.stringify(jsonRecord(ts, event))}\n`, "utf8");
    },
  };
}
