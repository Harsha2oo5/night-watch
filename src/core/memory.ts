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
