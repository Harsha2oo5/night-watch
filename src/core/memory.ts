// Team memory: small facts the team learns across jobs and nights, kept as JSON under state/.
// A fact is a hint ("express: tests are flaky in my-repo"), never a verdict: agents are told to
// treat it that way. Facts are redacted before they are stored, the same fact is kept once, and
// the file is written atomically. omega-memory's FileMemoryStore is not used: it locks its file
// with a symlink, which Windows refuses without developer mode (EPERM), and a few short facts
// need none of its record model.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./ledger.js";
import { redact } from "./redact.js";

export const DEFAULT_MEMORY_FILE = path.join("state", "memory.json");
export const MEMORY_VERSION = 1;

/** Most memories handed to an agent for one package. */
export const RECALL_LIMIT = 5;

/** Longest fact kept, in characters. */
export const MAX_FACT_CHARS = 300;

/** Most facts the file keeps; the oldest are dropped first. */
export const MAX_STORED_FACTS = 500;

export type FactKind = "flaky" | "peer";

/** What a caller wants remembered. */
export interface NewFact {
  /** The npm package the fact is about. */
  package: string;
  kind: FactKind;
  text: string;
}

export interface MemoryFact extends NewFact {
  id: string;
  /** ISO time the fact was first remembered. */
  at: string;
}

/** The memories this run added and the ones it used (recalled, or remembered again). */
export interface MemoryNotes {
  added: MemoryFact[];
  used: MemoryFact[];
}

export interface TeamMemory {
  /** Stores the fact once; an equal fact already stored is returned as it is and counts as used. */
  remember(fact: NewFact): MemoryFact;
  /** The newest memories about `pkg`, newest first, at most `limit` (default `RECALL_LIMIT`). */
  recall(pkg: string, limit?: number): MemoryFact[];
  /** What this instance added and used so far. */
  notes(): MemoryNotes;
}

export interface OpenMemoryOptions {
  /** Store file; defaults to `state/memory.json`. */
  file?: string;
  /** Clock for `at`, replaceable in tests. */
  now?: () => Date;
  /** Most facts the file keeps; defaults to `MAX_STORED_FACTS`. */
  maxFacts?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFact(value: unknown): value is MemoryFact {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.package === "string" &&
    (value.kind === "flaky" || value.kind === "peer") &&
    typeof value.text === "string" &&
    typeof value.at === "string"
  );
}

/** The facts in `text`, in stored order; undefined when the text is not a memory file. */
function parseFacts(text: string): MemoryFact[] | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(raw) || raw.version !== MEMORY_VERSION || !Array.isArray(raw.facts)) {
    return undefined;
  }
  return raw.facts.filter(isFact).map((fact) => ({ ...fact }));
}

/** Reads the file; a missing file is empty, and an unreadable one is set aside as `.corrupt`. */
function loadFacts(file: string): MemoryFact[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const facts = parseFacts(text);
  if (facts === undefined) {
    renameSync(file, `${file}.corrupt`);
    return [];
  }
  return facts;
}

function saveFacts(file: string, facts: readonly MemoryFact[], maxFacts: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const kept = facts.slice(-maxFacts);
  writeFileAtomic(file, `${JSON.stringify({ version: MEMORY_VERSION, facts: kept }, null, 2)}\n`);
}

function clean(text: string): string {
  return redact(text).replaceAll(/\s+/g, " ").trim().slice(0, MAX_FACT_CHARS);
}

/** Newest first; facts with the same time keep the later-stored one first. */
function newestFirst(facts: readonly MemoryFact[]): MemoryFact[] {
  return facts
    .map((fact, index) => ({ fact, index }))
    .sort((a, b) => (a.fact.at === b.fact.at ? b.index - a.index : b.fact.at.localeCompare(a.fact.at)))
    .map((entry) => entry.fact);
}

// ---------------------------------------------------------------------------------------------
// Facts from tool results.
// ---------------------------------------------------------------------------------------------

/** A tool call that finished: the tool's name, the package of its job, the target repo's name and the tool's result. */
export interface ToolOutcome {
  tool: string;
  pkg: string;
  repo: string;
  result: unknown;
}

/** The npm package a `peer <name>@<range> from <package>` line of an ERESOLVE report names; linear: it starts only at `peer`. */
const PEER_LINE = /\bpeer\s+((?:@[\w.~-]+\/)?[\w.~-]+)@/;

/** The peer dependency npm's ERESOLVE output says needs another version, or undefined when it names none. */
export function parsePeer(output: string): string | undefined {
  return PEER_LINE.exec(output)?.[1];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return undefined;
    }
  }
  return isObject(parsed) ? parsed : undefined;
}

/** A tool result, or the `content` of one wrapped as `{ content }` (JSON text is parsed). */
function resultOf(output: unknown): Record<string, unknown> | undefined {
  const record = asRecord(output);
  return record !== undefined && "content" in record ? (asRecord(record.content) ?? record) : record;
}

function peerFact(pkg: string, reason: string): NewFact {
  const peer = parsePeer(reason);
  const text =
    peer === undefined
      ? `${pkg} hit a peer dependency conflict (ERESOLVE); npm did not name the peer`
      : `${pkg} needs a peer upgrade of ${peer}`;
  return { package: pkg, kind: "peer", text };
}

/**
 * The fact a tool result teaches, or undefined when it teaches none: `run_tests` returning `flaky`,
 * or `apply_upgrade` skipping on a peer conflict (ERESOLVE).
 */
export function factFromToolResult(outcome: ToolOutcome): NewFact | undefined {
  const result = resultOf(outcome.result);
  if (result === undefined) {
    return undefined;
  }
  if (outcome.tool === "run_tests" && result.result === "flaky") {
    return { package: outcome.pkg, kind: "flaky", text: `${outcome.pkg}: tests are flaky in ${outcome.repo}` };
  }
  if (outcome.tool === "apply_upgrade" && result.skipped === true && typeof result.reason === "string" && result.reason.includes("ERESOLVE")) {
    return peerFact(outcome.pkg, result.reason);
  }
  return undefined;
}

/**
 * Remembers what a finished tool call taught. Memory is a convenience: a failure to store a fact is
 * reported to `onError` and never reaches the job.
 */
export function recordToolOutcome(memory: Pick<TeamMemory, "remember">, outcome: ToolOutcome, onError: (message: string) => void): void {
  try {
    const fact = factFromToolResult(outcome);
    if (fact !== undefined) {
      memory.remember(fact);
    }
  } catch (error) {
    onError(`could not remember a fact about ${outcome.pkg}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Memories in an agent's input.
// ---------------------------------------------------------------------------------------------

/** One line per memory for an agent's input: the fact and the day it was noted. */
export function memoryLines(facts: readonly MemoryFact[]): string[] {
  return facts.map((fact) => `${fact.text} (noted ${fact.at.slice(0, 10)})`);
}

/**
 * `output` with a `memories` list added: to its `content` when it is wrapped as `{ content }`, else to
 * the output itself. Unchanged when there are no memories or the output is not an object.
 */
export function withMemories(output: unknown, lines: readonly string[]): unknown {
  const record = asRecord(output);
  if (lines.length === 0 || record === undefined) {
    return output;
  }
  const content = "content" in record ? asRecord(record.content) : undefined;
  return content === undefined ? { ...record, memories: [...lines] } : { ...record, content: { ...content, memories: [...lines] } };
}

/** Opens the team memory over `state/memory.json` (or the given file). */
export function openTeamMemory(options: OpenMemoryOptions = {}): TeamMemory {
  const file = options.file ?? DEFAULT_MEMORY_FILE;
  const now = options.now ?? (() => new Date());
  const maxFacts = Math.max(1, options.maxFacts ?? MAX_STORED_FACTS);
  const added = new Map<string, MemoryFact>();
  const used = new Map<string, MemoryFact>();

  return {
    remember(fact) {
      const text = clean(fact.text);
      const facts = loadFacts(file);
      const known = facts.find((c) => c.package === fact.package && c.kind === fact.kind && c.text === text);
      if (known !== undefined) {
        used.set(known.id, known);
        return { ...known };
      }
      const stored: MemoryFact = {
        id: `mem_${randomBytes(6).toString("hex")}`,
        package: fact.package,
        kind: fact.kind,
        text,
        at: now().toISOString(),
      };
      saveFacts(file, [...facts, stored], maxFacts);
      added.set(stored.id, stored);
      return { ...stored };
    },
    recall(pkg, limit = RECALL_LIMIT) {
      const matching = loadFacts(file).filter((fact) => fact.package === pkg);
      const found = newestFirst(matching).slice(0, Math.max(0, limit));
      for (const fact of found) {
        used.set(fact.id, fact);
      }
      return found.map((fact) => ({ ...fact }));
    },
    notes: () => ({ added: [...added.values()], used: [...used.values()] }),
  };
}
