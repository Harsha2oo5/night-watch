// Job ledger: which upgrade jobs already have a verdict for the target's base commit.
// Stored as JSON and written atomically (temp file in the same folder, fsync, rename),
// so a crash can never leave a half-written ledger behind.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import type { RunLogger } from "./log.js";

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
  /** Version the package was upgraded from, when known (the morning report shows it). */
  fromVersion?: string;
  /** Whether the upgrade fixes a known vulnerability. */
  securityFix?: boolean;
  /** How long the tests took, in milliseconds. */
  testMs?: number;
  /** Risk the reviewer gave the upgrade: `low`, `med` or `high`. */
  risk?: string;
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

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEntry(value: unknown): value is LedgerEntry {
  return (
    isObject(value) &&
    typeof value.jobId === "string" &&
    value.jobId !== "" &&
    typeof value.baseSha === "string" &&
    value.baseSha !== "" &&
    VERDICTS.includes(value.verdict as LedgerVerdict) &&
    typeof value.reason === "string" &&
    typeof value.branch === "string" &&
    typeof value.finishedAt === "string"
  );
}

/** Parses and checks ledger text. Returns undefined for invalid JSON or a failed schema check. */
function parseLedger(text: string): Map<string, LedgerEntry> | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(raw) || raw.version !== LEDGER_VERSION || !isObject(raw.entries)) {
    return undefined;
  }
  const entries = new Map<string, LedgerEntry>();
  for (const [key, value] of Object.entries(raw.entries)) {
    if (!isEntry(value) || key !== entryKey(value.jobId, value.baseSha)) {
      return undefined;
    }
    entries.set(key, { ...value });
  }
  return entries;
}

/** File text, or undefined when the file does not exist. Other read errors are real I/O problems and propagate. */
function readIfExists(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** Deletes temp files that an interrupted write left next to `file`. Returns how many. */
function removeLeftoverTemps(file: string): number {
  const prefix = `${path.basename(file)}.`;
  let removed = 0;
  for (const name of readdirSync(path.dirname(file))) {
    if (name.startsWith(prefix) && name.endsWith(".tmp")) {
      rmSync(path.join(path.dirname(file), name), { force: true });
      removed += 1;
    }
  }
  return removed;
}

export interface LoadLedgerOptions {
  /** Ledger path. Defaults to `state/ledger.json`. */
  file?: string;
  /** Receives a warning when the ledger had to be recovered or reset. */
  logger?: Pick<RunLogger, "log">;
  /** Clock for `finishedAt`, replaceable in tests. */
  now?: () => Date;
}

export interface Ledger {
  readonly file: string;
  has(jobId: string, baseSha: string): boolean;
  get(jobId: string, baseSha: string): LedgerEntry | undefined;
  /**
   * Saves an entry. Idempotent: recording the same job again keeps one entry, and when
   * verdict, reason and branch are unchanged nothing is rewritten. A changed verdict
   * replaces the old one (a skipped job can be retried on a later scan).
   */
  record(input: LedgerRecordInput): LedgerEntry;
  list(): LedgerEntry[];
}

function sameResult(existing: LedgerEntry, input: LedgerRecordInput): boolean {
  return (
    existing.verdict === input.verdict &&
    existing.reason === input.reason &&
    existing.branch === input.branch &&
    (input.finishedAt === undefined || input.finishedAt === existing.finishedAt)
  );
}

/**
 * Loads the ledger, repairing it when needed; it never throws for a bad ledger file.
 * 1. Temp files left by a crash are deleted.
 * 2. If `ledger.json` is missing or fails the JSON/schema check, the last good copy
 *    (`ledger.json.bak`) is restored; a corrupt file is kept as `ledger.json.corrupt`.
 * 3. With no good copy the ledger starts empty. Either case logs a warning.
 */
export function loadLedger(options: LoadLedgerOptions = {}): Ledger {
  const { file = DEFAULT_LEDGER_FILE, logger, now = () => new Date() } = options;
  const backup = `${file}.bak`;
  const warn = (message: string): void =>
    logger?.log({ event: "ERROR", agent: "ledger", outcome: "WARNING", message });

  mkdirSync(path.dirname(file), { recursive: true });
  const removed = removeLeftoverTemps(file);
  if (removed > 0) {
    warn(`removed ${removed} leftover temp file(s) from an interrupted write of ${file}`);
  }

  let entries = new Map<string, LedgerEntry>();
  /** Text of the newest ledger known to be valid on disk; it becomes the backup on the next write. */
  let lastGood: string | undefined;

  const text = readIfExists(file);
  const parsed = text === undefined ? undefined : parseLedger(text);
  if (text !== undefined && parsed !== undefined) {
    entries = parsed;
    lastGood = text;
  } else {
    const backupText = readIfExists(backup);
    const backupParsed = backupText === undefined ? undefined : parseLedger(backupText);
    if (text !== undefined) {
      renameSync(file, `${file}.corrupt`);
    }
    if (backupText !== undefined && backupParsed !== undefined) {
      warn(`${file} was ${text === undefined ? "missing" : "corrupt"}; restored the last good copy`);
      entries = backupParsed;
      lastGood = backupText;
      writeFileAtomic(file, backupText);
    } else if (text !== undefined || backupText !== undefined) {
      warn(`${file} was corrupt and no good copy exists; starting with an empty ledger`);
    }
  }

  function persist(next: Map<string, LedgerEntry>): void {
    const nextText = serializeLedger(next.values());
    if (lastGood !== undefined) {
      writeFileAtomic(backup, lastGood);
    }
    writeFileAtomic(file, nextText);
    lastGood = nextText;
    entries = next;
  }

  return {
    file,
    has: (jobId, baseSha) => entries.has(entryKey(jobId, baseSha)),
    get: (jobId, baseSha) => {
      const entry = entries.get(entryKey(jobId, baseSha));
      return entry === undefined ? undefined : { ...entry };
    },
    record(input) {
      if (input.jobId === "" || input.baseSha === "") {
        throw new Error("A ledger entry needs a non-empty jobId and baseSha");
      }
      if (!VERDICTS.includes(input.verdict)) {
        throw new Error(`Unknown verdict ${JSON.stringify(input.verdict)}`);
      }
      const key = entryKey(input.jobId, input.baseSha);
      const existing = entries.get(key);
      if (existing !== undefined && sameResult(existing, input)) {
        return { ...existing };
      }
      const entry: LedgerEntry = { ...input, finishedAt: input.finishedAt ?? now().toISOString() };
      // The in-memory ledger changes only after the write succeeded.
      persist(new Map(entries).set(key, entry));
      return { ...entry };
    },
    list: () => [...entries.values()].map((entry) => ({ ...entry })),
  };
}
