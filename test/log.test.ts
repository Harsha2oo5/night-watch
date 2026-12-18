import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EVENT_TYPES, createRunLogger, formatDuration, type EventType } from "../src/core/log.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "night-watch-log-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const fixedNow = (): Date => new Date("2026-12-20T23:04:11.512Z");

function readLines(file: string): string[] {
  return readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
}

describe("formatDuration", () => {
  it.each([
    [0, "0ms"],
    [850.9, "850ms"],
    [1000, "1s"],
    [45_900, "45s"],
    [134_000, "2m14s"],
    [303_000, "5m03s"],
    [3_725_000, "1h02m05s"],
  ])("formats %d ms as %s", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

describe("createRunLogger", () => {
  it("writes a readable line and a JSON line for one event", () => {
    const logger = createRunLogger({ runId: "run-1", dir, now: fixedNow });
    logger.log({
      event: "STEP END",
      agent: "tester",
      job: "express@5.1.0",
      step: "testing",
      outcome: "PASS",
      durationMs: 134_000,
    });
    expect(readLines(logger.logPath)).toEqual([
      "2026-12-20T23:04:11Z  TESTER    express@5.1.0  testing  PASS  2m14s",
    ]);
    expect(readLines(logger.jsonlPath).map((l) => JSON.parse(l))).toEqual([
      {
        ts: "2026-12-20T23:04:11Z",
        event: "STEP END",
        agent: "tester",
        job: "express@5.1.0",
        step: "testing",
        outcome: "PASS",
        durationMs: 134_000,
      },
    ]);
    expect(logger.logPath).toBe(path.join(dir, "run-1.log"));
    expect(logger.jsonlPath).toBe(path.join(dir, "run-1.jsonl"));
    expect(logger.runId).toBe("run-1");
  });

  it("names the event for events other than a finished step", () => {
    const logger = createRunLogger({ runId: "r", dir, now: fixedNow });
    logger.log({ event: "STEP START", agent: "upgrader", job: "lodash@4.17.21", step: "upgrading" });
    logger.log({ event: "HEARTBEAT", message: "idle, next scan 02:00" });
    logger.log({ event: "SHIFT END" });
    expect(readLines(logger.logPath)).toEqual([
      "2026-12-20T23:04:11Z  UPGRADER  STEP START  lodash@4.17.21  upgrading",
      "2026-12-20T23:04:11Z  SUPERVISOR  HEARTBEAT  idle, next scan 02:00",
      "2026-12-20T23:04:11Z  SUPERVISOR  SHIFT END",
    ]);
  });

  it("logs every event type to both files, one line each", () => {
    const logger = createRunLogger({ runId: "all", dir, now: fixedNow });
    for (const event of EVENT_TYPES) {
      logger.log({ event });
    }
    const jsonl = readLines(logger.jsonlPath).map((l) => (JSON.parse(l) as { event: EventType }).event);
    expect(jsonl).toEqual([...EVENT_TYPES]);
    expect(readLines(logger.logPath)).toHaveLength(EVENT_TYPES.length);
  });

  it("creates missing folders and appends across restarts", () => {
    const nested = path.join(dir, "a", "b");
    createRunLogger({ runId: "resume", dir: nested, now: fixedNow }).log({ event: "RUN START" });
    const second = createRunLogger({ runId: "resume", dir: nested, now: fixedNow });
    second.log({ event: "RESUMED", message: "from map item 2 / testing" });
    expect(readLines(second.logPath)).toHaveLength(2);
    expect(readLines(second.jsonlPath)).toHaveLength(2);
  });

  it("keeps each event on one line", () => {
    const logger = createRunLogger({ runId: "multi", dir, now: fixedNow });
    logger.log({ event: "ERROR", message: "first line\nsecond line\r\nthird" });
    const lines = readLines(logger.logPath);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("first line second line third");
    const record = JSON.parse(readLines(logger.jsonlPath)[0] ?? "{}") as { message: string };
    expect(record.message).toBe("first line\nsecond line\r\nthird");
  });

  it("omits an invalid duration", () => {
    const logger = createRunLogger({ runId: "dur", dir, now: fixedNow });
    logger.log({ event: "STEP END", durationMs: -5 });
    logger.log({ event: "STEP END", durationMs: Number.NaN });
    expect(readLines(logger.jsonlPath).join("")).not.toContain("durationMs");
    expect(readLines(logger.logPath)[0]).toBe("2026-12-20T23:04:11Z  SUPERVISOR");
  });

  it("uses the real clock by default", () => {
    const logger = createRunLogger({ runId: "clock", dir });
    logger.log({ event: "SHIFT START" });
    expect(readLines(logger.logPath)[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ {2}SUPERVISOR/);
  });

  it("writes to runs/ in the working directory by default", () => {
    const previous = process.cwd();
    process.chdir(dir);
    try {
      const logger = createRunLogger({ runId: "default-dir", now: fixedNow });
      logger.log({ event: "SHIFT START" });
      expect(existsSync(path.join(dir, "runs", "default-dir.log"))).toBe(true);
    } finally {
      process.chdir(previous);
    }
  });

  it.each(["", "../escape", "a/b", "a b", ".hidden", ".."])("rejects run id %j", (runId) => {
    expect(() => createRunLogger({ runId, dir })).toThrow(/Invalid run id/);
  });
});

describe("log redaction", () => {
  // Built at runtime so no key-shaped literal sits in the repo.
  const groqKey = "gsk_" + "Zy9x".repeat(8);
  const googleKey = "AIza" + "Sy-x_".repeat(7);
  const sonarToken = "sqp_" + "9876543210".repeat(4);

  it("never writes secrets to either file, in any field", () => {
    const logger = createRunLogger({ runId: "secrets", dir, now: fixedNow });
    logger.log({
      event: "ERROR",
      agent: `agent ${googleKey}`,
      job: `pkg@1 ${sonarToken}`,
      step: `GROQ_API_KEY=${groqKey}`,
      outcome: `Bearer abcdefgh12345678`,
      message: `request failed: SONAR_TOKEN=${sonarToken} key ${groqKey}`,
    });
    const text = readFileSync(logger.logPath, "utf8");
    const json = readFileSync(logger.jsonlPath, "utf8");
    for (const secret of [groqKey, googleKey, sonarToken, "abcdefgh12345678"]) {
      expect(text).not.toContain(secret);
      expect(json).not.toContain(secret);
    }
    expect(text).toContain("[REDACTED]");
    expect(json).toContain("[REDACTED]");
    expect(text).toContain("GROQ_API_KEY=[REDACTED]");
  });
});
