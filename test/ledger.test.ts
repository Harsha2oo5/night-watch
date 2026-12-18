import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LogEvent } from "../src/core/log.js";

// Wraps renameSync so one test can make the rename fail, like a crash right before it.
const renameControl = vi.hoisted(() => ({ failFor: undefined as string | undefined }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: string, to: string): void => {
      if (renameControl.failFor !== undefined && to === renameControl.failFor) {
        throw new Error("simulated crash before rename");
      }
      actual.renameSync(from, to);
    },
  };
});

const { DEFAULT_LEDGER_FILE, loadLedger, serializeLedger } = await import("../src/core/ledger.js");
type LedgerRecordInput = import("../src/core/ledger.js").LedgerRecordInput;

const SHA = "a1b2c3d4e5f6";
const FINISHED = "2026-12-20T23:04:11.000Z";

let dir: string;
let file: string;
let events: LogEvent[];
const logger = {
  log: (event: LogEvent): void => {
    events.push(event);
  },
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "night-watch-ledger-"));
  file = path.join(dir, "state", "ledger.json");
  events = [];
  renameControl.failFor = undefined;
});

afterEach(() => {
  renameControl.failFor = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function job(overrides: Partial<LedgerRecordInput> = {}): LedgerRecordInput {
  return {
    jobId: "lodash@4.17.21",
    baseSha: SHA,
    verdict: "safe",
    reason: "tests pass, patch bump",
    branch: "night-watch/lodash-4.17.21",
    finishedAt: FINISHED,
    ...overrides,
  };
}

function stateFiles(): string[] {
  return readdirSync(path.dirname(file)).sort();
}

describe("loadLedger", () => {
  it("starts empty and quiet when no ledger exists yet", () => {
    const ledger = loadLedger({ file, logger });
    expect(ledger.list()).toEqual([]);
    expect(ledger.has("lodash@4.17.21", SHA)).toBe(false);
    expect(ledger.get("lodash@4.17.21", SHA)).toBeUndefined();
    expect(events).toEqual([]);
  });

  it("uses state/ledger.json by default", () => {
    expect(loadLedger({ file: path.join(dir, DEFAULT_LEDGER_FILE) }).file).toBe(
      path.join(dir, "state", "ledger.json"),
    );
  });
});

describe("record and round trip", () => {
  it("saves entries to disk and reads them back after a reload", () => {
    const ledger = loadLedger({ file });
    ledger.record(job());
    ledger.record(
      job({ jobId: "express@5.1.0", verdict: "review", reason: "major bump", branch: "night-watch/express-5.1.0" }),
    );

    const reloaded = loadLedger({ file, logger });
    expect(reloaded.list().map((e) => e.jobId)).toEqual(["express@5.1.0", "lodash@4.17.21"]);
    expect(reloaded.has("lodash@4.17.21", SHA)).toBe(true);
    expect(reloaded.get("lodash@4.17.21", SHA)).toEqual(job());
    expect(events).toEqual([]);
    expect(stateFiles()).toEqual(["ledger.json", "ledger.json.bak"]);
  });

  it("keys entries by job id and base commit", () => {
    const ledger = loadLedger({ file });
    ledger.record(job());
    expect(ledger.has("lodash@4.17.21", "another-sha")).toBe(false);
    ledger.record(job({ baseSha: "another-sha", verdict: "broken" }));
    expect(ledger.list()).toHaveLength(2);
    expect(ledger.get("lodash@4.17.21", "another-sha")?.verdict).toBe("broken");
  });

  it("stamps finishedAt from the clock when none is given", () => {
    const ledger = loadLedger({ file, now: () => new Date(FINISHED) });
    const { finishedAt: _omit, ...withoutTime } = job();
    expect(ledger.record(withoutTime).finishedAt).toBe(FINISHED);
  });

  it("keeps the previous good copy as ledger.json.bak", () => {
    const ledger = loadLedger({ file });
    ledger.record(job());
    const afterFirst = readFileSync(file, "utf8");
    ledger.record(job({ jobId: "express@5.1.0" }));
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(afterFirst);
  });

  it("is idempotent: recording the same job twice keeps one entry and does not rewrite", () => {
    const ledger = loadLedger({ file, now: () => new Date(FINISHED) });
    ledger.record(job());
    const before = readFileSync(file, "utf8");
    ledger.record(job());
    const { finishedAt: _omit, ...withoutTime } = job();
    ledger.record(withoutTime);
    expect(ledger.list()).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(existsSync(`${file}.bak`)).toBe(false);
  });

  it("replaces the entry when the verdict changes, still keeping one entry", () => {
    const ledger = loadLedger({ file });
    ledger.record(job({ verdict: "skipped", reason: "peer conflict" }));
    ledger.record(job({ verdict: "safe" }));
    expect(ledger.list()).toHaveLength(1);
    expect(loadLedger({ file }).get("lodash@4.17.21", SHA)?.verdict).toBe("safe");
  });

  it("returns copies, so callers cannot change the ledger by accident", () => {
    const ledger = loadLedger({ file });
    ledger.record(job());
    const entry = ledger.get("lodash@4.17.21", SHA);
    if (entry === undefined) {
      throw new Error("entry missing");
    }
    entry.verdict = "broken";
    ledger.list()[0]!.verdict = "broken";
    expect(ledger.get("lodash@4.17.21", SHA)?.verdict).toBe("safe");
  });

  it("rejects an empty job id, an empty sha and an unknown verdict", () => {
    const ledger = loadLedger({ file });
    expect(() => ledger.record(job({ jobId: "" }))).toThrow(/non-empty/);
    expect(() => ledger.record(job({ baseSha: "" }))).toThrow(/non-empty/);
    expect(() => ledger.record(job({ verdict: "fine" as never }))).toThrow(/Unknown verdict/);
    expect(ledger.list()).toEqual([]);
  });
});

describe("recovery", () => {
  function seedTwoGenerations(): void {
    const ledger = loadLedger({ file });
    ledger.record(job());
    ledger.record(job({ jobId: "express@5.1.0" }));
  }

  it("recovers from corrupt JSON using the last good copy", () => {
    seedTwoGenerations();
    writeFileSync(file, "{ this is not json", "utf8");

    const ledger = loadLedger({ file, logger });
    // The backup is the ledger before the second record.
    expect(ledger.list().map((e) => e.jobId)).toEqual(["lodash@4.17.21"]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "ERROR", agent: "ledger", outcome: "WARNING" });
    expect(events[0]?.message).toMatch(/corrupt; restored the last good copy/);
    expect(readFileSync(`${file}.corrupt`, "utf8")).toBe("{ this is not json");
    // The restored ledger is valid on disk, so a second load is quiet.
    events = [];
    expect(loadLedger({ file, logger }).list()).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it("recovers from a truncated file", () => {
    seedTwoGenerations();
    const full = readFileSync(file, "utf8");
    writeFileSync(file, full.slice(0, Math.floor(full.length / 2)), "utf8");

    const ledger = loadLedger({ file, logger });
    expect(ledger.has("lodash@4.17.21", SHA)).toBe(true);
    expect(events[0]?.message).toMatch(/restored the last good copy/);
  });

  it("treats valid JSON with the wrong shape as corrupt", () => {
    seedTwoGenerations();
    const wrongShapes = [
      "[]",
      "null",
      JSON.stringify({ version: 2, entries: {} }),
      JSON.stringify({ version: 1, entries: [] }),
      JSON.stringify({ version: 1, entries: { "x#y": { jobId: "x" } } }),
      // key does not match the entry it holds
      JSON.stringify({ version: 1, entries: { wrong: job() } }),
      // unknown verdict
      JSON.stringify({ version: 1, entries: { [`lodash@4.17.21#${SHA}`]: { ...job(), verdict: "fine" } } }),
    ];
    for (const shape of wrongShapes) {
      writeFileSync(file, shape, "utf8");
      events = [];
      expect(loadLedger({ file, logger }).list().map((e) => e.jobId)).toEqual(["lodash@4.17.21"]);
      expect(events).toHaveLength(1);
    }
  });

  it("restores from the backup when ledger.json is missing", () => {
    seedTwoGenerations();
    rmSync(file);
    const ledger = loadLedger({ file, logger });
    expect(ledger.list()).toHaveLength(1);
    expect(events[0]?.message).toMatch(/missing; restored the last good copy/);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(`${file}.corrupt`)).toBe(false);
  });

  it("starts empty with a warning, and does not throw, when there is no good copy", () => {
    loadLedger({ file }); // creates the folder
    writeFileSync(file, "garbage", "utf8");

    const ledger = loadLedger({ file, logger });
    expect(ledger.list()).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0]?.message).toMatch(/no good copy exists; starting with an empty ledger/);

    // It is usable afterwards.
    ledger.record(job());
    expect(loadLedger({ file }).has("lodash@4.17.21", SHA)).toBe(true);
  });

  it("starts empty when both the file and the backup are corrupt", () => {
    seedTwoGenerations();
    writeFileSync(file, "{", "utf8");
    writeFileSync(`${file}.bak`, "also bad", "utf8");
    const ledger = loadLedger({ file, logger });
    expect(ledger.list()).toEqual([]);
    expect(events).toHaveLength(1);
  });

  it("works without a logger", () => {
    seedTwoGenerations();
    writeFileSync(file, "{", "utf8");
    expect(loadLedger({ file }).list()).toHaveLength(1);
  });
});

describe("crash safety", () => {
  it("keeps the old ledger intact and cleans up the temp file after a crash before the rename", () => {
    const ledger = loadLedger({ file });
    ledger.record(job());
    const before = readFileSync(file, "utf8");

    // The process "dies" after the temp file is written and fsync'd, before the rename.
    renameControl.failFor = file;
    expect(() => ledger.record(job({ jobId: "express@5.1.0" }))).toThrow(/simulated crash/);
    renameControl.failFor = undefined;

    const leftovers = stateFiles().filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toBe(before);
    // A failed write must not change what the running ledger reports.
    expect(ledger.has("express@5.1.0", SHA)).toBe(false);

    // A new process loads: old data intact, temp file gone.
    const restarted = loadLedger({ file, logger });
    expect(restarted.list().map((e) => e.jobId)).toEqual(["lodash@4.17.21"]);
    expect(stateFiles().filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(events).toHaveLength(1);
    expect(events[0]?.message).toMatch(/removed 1 leftover temp file/);

    // And the interrupted job can simply be recorded again.
    restarted.record(job({ jobId: "express@5.1.0" }));
    expect(loadLedger({ file }).has("express@5.1.0", SHA)).toBe(true);
  });

  it("removes temp files of any earlier write on load, and leaves other files alone", () => {
    const ledger = loadLedger({ file });
    ledger.record(job());
    const folder = path.dirname(file);
    writeFileSync(path.join(folder, "ledger.json.1234-abcd.tmp"), "{ half", "utf8");
    writeFileSync(path.join(folder, "ledger.json.bak.1234-abcd.tmp"), "{ half", "utf8");
    writeFileSync(path.join(folder, "workflow-runs.json.tmp"), "keep me", "utf8");

    loadLedger({ file });
    // Only the ledger's own temp files go; the first record made no backup yet.
    expect(stateFiles()).toEqual(["ledger.json", "workflow-runs.json.tmp"]);
  });

  it("writes the same text for the same entries, whatever the order", () => {
    const a = { ...job(), finishedAt: FINISHED };
    const b = { ...job({ jobId: "express@5.1.0" }), finishedAt: FINISHED };
    expect(serializeLedger([a, b])).toBe(serializeLedger([b, a]));
  });
});
