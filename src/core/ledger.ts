// Job ledger: which upgrade jobs already have a verdict for the target's base commit.
// Stored as JSON and written atomically (temp file in the same folder, fsync, rename),
// so a crash can never leave a half-written ledger behind.
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";
import path from "node:path";

export const VERDICTS = ["safe", "review", "broken", "skipped"] as const;
export type LedgerVerdict = (typeof VERDICTS)[number];

export interface LedgerEntry {
  /** `<pkg>@<toVersion>`. */
  jobId: string;
  /** Base commit SHA of the target repository the job was judged against. */
  baseSha: string;
  verdict: LedgerVerdict;
  reason: string;
  branch: string;
  /** ISO timestamp. */
  finishedAt: string;
}

/** What callers pass to `record`: `finishedAt` defaults to the current time. */
export type LedgerRecordInput = Omit<LedgerEntry, "finishedAt"> & { finishedAt?: string };

export const LEDGER_VERSION = 1;
export const DEFAULT_LEDGER_FILE = path.join("state", "ledger.json");

/** The JSON document on disk. */
export interface LedgerFile {
  version: typeof LEDGER_VERSION;
  entries: Record<string, LedgerEntry>;
}

/** Key of an entry: the job id plus the base commit it was judged against. */
export function entryKey(jobId: string, baseSha: string): string {
  return `${jobId}#${baseSha}`;
}

/** Stable text for a set of entries: sorted by key, so equal ledgers give equal files. */
export function serializeLedger(entries: Iterable<LedgerEntry>): string {
  const sorted: Record<string, LedgerEntry> = {};
  const all = [...entries].sort((a, b) =>
    entryKey(a.jobId, a.baseSha).localeCompare(entryKey(b.jobId, b.baseSha)),
  );
  for (const entry of all) {
    sorted[entryKey(entry.jobId, entry.baseSha)] = entry;
  }
  const document: LedgerFile = { version: LEDGER_VERSION, entries: sorted };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Writes `text` to `file` atomically: the text goes to a temp file in the same folder,
 * is flushed to disk, then renamed over `file`. If the process dies before the rename,
 * `file` keeps its old content and the temp file is left for the next load to remove.
 */
export function writeFileAtomic(file: string, text: string): void {
  const dir = path.dirname(file);
  const temp = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(temp, "wx");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
  syncDirectory(dir);
}

/** Flushes the folder entry so the rename itself survives a power cut (not possible on Windows). */
function syncDirectory(dir: string): void {
  if (process.platform === "win32") {
    return;
  }
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
