import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_FACT_CHARS,
  MAX_STORED_FACTS,
  RECALL_LIMIT,
  openTeamMemory,
  type TeamMemory,
} from "../src/core/memory.js";

let dir: string;
let file: string;
let tick: number;

/** A clock that moves forward one minute per call, so facts have distinct times. */
function clock(): Date {
  tick += 1;
  return new Date(Date.UTC(2026, 11, 18, 0, 0, 0) + tick * 60_000);
}

function open(): TeamMemory {
  return openTeamMemory({ file, now: clock });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "night-watch-memory-"));
  file = path.join(dir, "state", "memory.json");
  tick = 0;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("store and recall", () => {
  it("recalls a fact in a later session from the file", () => {
    const stored = open().remember({ package: "express", kind: "flaky", text: "express: tests are flaky in shop" });
    expect(existsSync(file)).toBe(true);

    const recalled = open().recall("express");
    expect(recalled).toEqual([stored]);
    expect(recalled[0]?.at).toBe("2026-12-18T00:01:00.000Z");
  });

  it("recalls only the facts about the package asked for", () => {
    const memory = open();
    memory.remember({ package: "express", kind: "flaky", text: "express: tests are flaky in shop" });
    memory.remember({ package: "lodash", kind: "peer", text: "lodash needs a peer upgrade of react" });

    expect(memory.recall("lodash").map((fact) => fact.package)).toEqual(["lodash"]);
    expect(memory.recall("zod")).toEqual([]);
  });

  it("recalls nothing when no file exists", () => {
    expect(open().recall("express")).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it("leaves no temp files behind", () => {
    open().remember({ package: "express", kind: "flaky", text: "a fact" });
    expect(readdirSync(path.dirname(file))).toEqual(["memory.json"]);
  });
});

describe("dedupe", () => {
  it("stores the same fact once", () => {
    const memory = open();
    const first = memory.remember({ package: "express", kind: "flaky", text: "express: tests are flaky in shop" });
    const again = memory.remember({ package: "express", kind: "flaky", text: "express:   tests are flaky in shop " });

    expect(again).toEqual(first);
    expect(memory.recall("express")).toHaveLength(1);
    expect(memory.notes().added).toHaveLength(1);
  });

  it("counts a repeated fact as used, not added, in a later session", () => {
    const first = open().remember({ package: "express", kind: "flaky", text: "a fact" });

    const memory = open();
    memory.remember({ package: "express", kind: "flaky", text: "a fact" });

    expect(memory.notes()).toEqual({ added: [], used: [first] });
  });

  it("keeps facts that differ in kind or text", () => {
    const memory = open();
    memory.remember({ package: "express", kind: "flaky", text: "express: tests are flaky in shop" });
    memory.remember({ package: "express", kind: "peer", text: "express: tests are flaky in shop" });
    memory.remember({ package: "express", kind: "flaky", text: "express: tests are flaky in blog" });

    expect(memory.recall("express")).toHaveLength(3);
  });
});

describe("limit and order", () => {
  it("returns the newest first and at most five by default", () => {
    const memory = open();
    for (let n = 1; n <= RECALL_LIMIT + 2; n += 1) {
      memory.remember({ package: "express", kind: "flaky", text: `fact ${n}` });
    }

    expect(memory.recall("express").map((fact) => fact.text)).toEqual(["fact 7", "fact 6", "fact 5", "fact 4", "fact 3"]);
  });

  it("honours a smaller limit and a limit of zero", () => {
    const memory = open();
    memory.remember({ package: "express", kind: "flaky", text: "fact 1" });
    memory.remember({ package: "express", kind: "flaky", text: "fact 2" });

    expect(memory.recall("express", 1).map((fact) => fact.text)).toEqual(["fact 2"]);
    expect(memory.recall("express", 0)).toEqual([]);
  });

  it("puts the later-stored fact first when two share a time", () => {
    const memory = openTeamMemory({ file, now: () => new Date("2026-12-18T03:00:00Z") });
    memory.remember({ package: "express", kind: "flaky", text: "older" });
    memory.remember({ package: "express", kind: "flaky", text: "newer" });

    expect(memory.recall("express").map((fact) => fact.text)).toEqual(["newer", "older"]);
  });

  it("drops the oldest facts past the file's cap", () => {
    const memory = openTeamMemory({ file, now: clock, maxFacts: 3 });
    for (let n = 1; n <= 4; n += 1) {
      memory.remember({ package: "express", kind: "flaky", text: `fact ${n}` });
    }

    const kept = JSON.parse(readFileSync(file, "utf8")) as { facts: unknown[] };
    expect(kept.facts).toHaveLength(3);
    expect(memory.recall("express", 1000).map((fact) => fact.text)).toEqual(["fact 4", "fact 3", "fact 2"]);
    expect(MAX_STORED_FACTS).toBeGreaterThan(RECALL_LIMIT);
  });
});

describe("notes", () => {
  it("lists what a session added and what it used", () => {
    open().remember({ package: "express", kind: "flaky", text: "old fact" });

    const memory = open();
    const added = memory.remember({ package: "lodash", kind: "peer", text: "new fact" });
    const recalled = memory.recall("express");

    expect(memory.notes().added).toEqual([added]);
    expect(memory.notes().used).toEqual(recalled);
  });
});

describe("safe contents", () => {
  it("redacts secrets and bounds the length before storing", () => {
    const stored = open().remember({
      package: "express",
      kind: "peer",
      text: `npm error token=hunter2 ${"x".repeat(MAX_FACT_CHARS * 2)}`,
    });

    expect(stored.text).toContain("[REDACTED]");
    expect(stored.text).not.toContain("hunter2");
    expect(stored.text.length).toBeLessThanOrEqual(MAX_FACT_CHARS);
    expect(readFileSync(file, "utf8")).not.toContain("hunter2");
  });
});

describe("a damaged file", () => {
  it("sets an unreadable file aside and starts empty", () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{ not json");

    const memory = open();
    expect(memory.recall("express")).toEqual([]);
    expect(readFileSync(`${file}.corrupt`, "utf8")).toBe("{ not json");

    memory.remember({ package: "express", kind: "flaky", text: "a fact" });
    expect(memory.recall("express")).toHaveLength(1);
  });

  it("sets aside a file with another version", () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 99, facts: [] }));

    expect(open().recall("express")).toEqual([]);
    expect(existsSync(`${file}.corrupt`)).toBe(true);
  });

  it("skips records that are not facts and keeps the rest", () => {
    mkdirSync(path.dirname(file), { recursive: true });
    const good = { id: "mem_1", package: "express", kind: "flaky", text: "kept", at: "2026-12-18T00:00:00.000Z" };
    writeFileSync(file, JSON.stringify({ version: 1, facts: [good, { id: 7 }, "text", null, { ...good, kind: "other" }] }));

    expect(open().recall("express")).toEqual([good]);
  });

  it("rethrows a read error that is not a missing file", () => {
    // A folder where the file should be makes readFileSync fail with EISDIR.
    mkdirSync(file, { recursive: true });
    expect(() => open().recall("express")).toThrow();
  });
});
