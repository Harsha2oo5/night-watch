import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemoryFact, MemoryNotes } from "../src/core/memory.js";
import {
  DEFAULT_REPORTS_DIR,
  MAX_REPORTED_MEMORIES,
  createReportTool,
  formatDuration,
  renderReport,
  reportFileName,
  safeRunId,
  writeReport,
  writeReportTool,
  type ReportInput,
  type ReportJob,
} from "../src/tools/report.js";

const FAKE_KEY = `gsk_${"a1B2c3D4".repeat(4)}`;

function job(overrides: Partial<ReportJob>): ReportJob {
  return {
    package: "left-pad",
    from: "1.0.0",
    to: "1.1.0",
    verdict: "safe",
    reason: "tests pass",
    branch: "night-watch/left-pad-1.1.0",
    ...overrides,
  };
}

function input(overrides: Partial<ReportInput> = {}): ReportInput {
  return {
    runId: "run-123",
    date: "2026-12-18",
    jobs: [
      job({}),
      job({ package: "express", from: "4.0.0", to: "5.0.0", verdict: "review", reason: "major jump", branch: "night-watch/express-5.0.0" }),
      job({ package: "webpack", verdict: "broken", reason: "tests failed on both runs" }),
      job({ package: "lodash", from: "4.17.20", to: "4.17.21", securityFix: true, reason: "fixes CVE" }),
    ],
    summary: { jobsDone: 4, unfinished: 1, skipped: 0, durationMs: 7_380_000 },
    ...overrides,
  };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "night-watch-report-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("file names", () => {
  it("builds <date>-<run-id>.md", () => {
    expect(reportFileName("run-123", "2026-12-18")).toBe("2026-12-18-run-123.md");
  });

  it("keeps a run id to one safe path segment", () => {
    expect(safeRunId("../../evil run/id")).toBe("evil-run-id");
    expect(safeRunId("a".repeat(100))).toHaveLength(64);
  });

  it("handles long adversarial run ids in linear time", () => {
    const started = Date.now();
    expect(safeRunId(`${"-.".repeat(50_000)}x${".".repeat(100_000)}!`)).toBe("x");
    expect(() => safeRunId(".".repeat(200_000))).toThrow(/Invalid run id/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("rejects an empty run id and a bad date", () => {
    expect(() => safeRunId("///")).toThrow(/Invalid run id/);
    expect(() => reportFileName("run", "18-12-2026")).toThrow(/Invalid report date/);
  });
});

describe("formatDuration", () => {
  it("uses seconds, minutes or hours", () => {
    expect(formatDuration(5_000)).toBe("5s");
    expect(formatDuration(95_000)).toBe("1m 35s");
    expect(formatDuration(7_380_000)).toBe("2h 3m");
    expect(formatDuration(-1)).toBe("0s");
  });
});

describe("renderReport", () => {
  const text = renderReport(input(), "2026-12-18");

  it("has a summary table with one row per job", () => {
    expect(text).toContain("| Package | From → to | Verdict | Reason | Branch |");
    expect(text).toContain("| express | 4.0.0 → 5.0.0 | review | major jump | night-watch/express-5.0.0 |");
    expect(text).toContain("| webpack | 1.0.0 → 1.1.0 | broken | tests failed on both runs |");
  });

  it("lists security fixes first in their section and in the table", () => {
    expect(text.indexOf("| lodash")).toBeLessThan(text.indexOf("| left-pad"));
    expect(text).toContain("lodash** 4.17.20 → 4.17.21: **Security fix.** fixes CVE");
  });

  it("has a section per verdict and a run summary", () => {
    expect(text).toContain("## Safe to merge (2)");
    expect(text).toContain("## Needs review (1)");
    expect(text).toContain("## Broken (1)");
    expect(text).not.toContain("## Skipped");
    expect(text).toContain("- Jobs done: 4");
    expect(text).toContain("- Unfinished: 1");
    expect(text).toContain("- Duration: 2h 3m");
  });

  it("shows None for an empty section and a note when no jobs ran", () => {
    const empty = renderReport(input({ jobs: [] }), "2026-12-18");
    expect(empty).toContain("No upgrade jobs ran in this run.");
    expect(empty).toContain("## Broken (0)");
    expect(empty).toContain("None.");
  });

  it("adds a Skipped section only when a job was skipped", () => {
    const withSkipped = renderReport(
      input({ jobs: [job({ package: "old", verdict: "skipped", reason: "peer conflict", branch: undefined })] }),
      "2026-12-18",
    );
    expect(withSkipped).toContain("## Skipped (1)");
    expect(withSkipped).toContain("| old | 1.0.0 → 1.1.0 | skipped | peer conflict | - |");
  });

  it("keeps a reason on one row and escapes pipes", () => {
    const messy = renderReport(input({ jobs: [job({ reason: "a | b\nsecond line\r\nthird" })] }), "2026-12-18");
    expect(messy).toContain("| a \\| b second line third |");
  });

  it("orders jobs of the same kind by package name", () => {
    const sorted = renderReport(input({ jobs: [job({ package: "b" }), job({ package: "a" })] }), "2026-12-18");
    expect(sorted.indexOf("| a |")).toBeLessThan(sorted.indexOf("| b |"));
  });
});

describe("renderReport with adversarial whitespace", () => {
  it("collapses long whitespace runs without backtracking", () => {
    const reason = `a${" ".repeat(100_000)}b${" \t".repeat(50_000)}`;
    const started = Date.now();
    const text = renderReport(input({ jobs: [job({ reason })] }), "2026-12-18");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(text).toContain("a");
    const collapsed = renderReport(input({ jobs: [job({ reason: "a \n \n b" })] }), "2026-12-18");
    expect(collapsed).toContain("| a b |");
  });
});

describe("writeReport", () => {
  it("writes reports/<date>-<run-id>.md and returns counts", () => {
    const result = writeReport(input(), { reportsDir: dir });
    expect(result.path).toBe(path.join(dir, "2026-12-18-run-123.md"));
    expect(result.counts).toEqual({ safe: 2, review: 1, broken: 1, skipped: 0 });
    const onDisk = readFileSync(result.path, "utf8");
    expect(onDisk).toContain("# Night Watch morning report, 2026-12-18");
    expect(result.bytes).toBe(Buffer.byteLength(onDisk, "utf8"));
  });

  it("uses the clock for the date when none is given", () => {
    const result = writeReport(input({ date: undefined }), { reportsDir: dir, now: () => new Date("2027-01-02T03:04:05Z") });
    expect(path.basename(result.path)).toBe("2027-01-02-run-123.md");
  });

  it("creates the reports folder when it is missing", () => {
    const nested = path.join(dir, "a", "b");
    writeReport(input(), { reportsDir: nested });
    expect(readdirSync(nested)).toEqual(["2026-12-18-run-123.md"]);
  });

  it("overwrites cleanly when run again and leaves no temp files", () => {
    writeReport(input(), { reportsDir: dir });
    const second = writeReport(input({ summary: { jobsDone: 9, unfinished: 0, skipped: 0, durationMs: 1000 } }), { reportsDir: dir });
    expect(readdirSync(dir)).toEqual(["2026-12-18-run-123.md"]);
    const text = readFileSync(second.path, "utf8");
    expect(text).toContain("- Jobs done: 9");
    expect(text).not.toContain("- Jobs done: 4");
  });

  it("does not touch another run's report", () => {
    writeReport(input({ runId: "run-1" }), { reportsDir: dir });
    writeFileSync(path.join(dir, "keep.md"), "keep");
    writeReport(input({ runId: "run-2" }), { reportsDir: dir });
    expect(readdirSync(dir).sort((a, b) => a.localeCompare(b))).toEqual([
      "2026-12-18-run-1.md",
      "2026-12-18-run-2.md",
      "keep.md",
    ]);
  });

  it("redacts secrets everywhere in the report", () => {
    const secret = input({
      jobs: [job({ reason: `failed with ${FAKE_KEY} and token=hunter2value`, branch: `night-watch/x-${FAKE_KEY}` })],
    });
    const text = readFileSync(writeReport(secret, { reportsDir: dir }).path, "utf8");
    expect(text).not.toContain(FAKE_KEY);
    expect(text).not.toContain("hunter2value");
    expect(text).toContain("[REDACTED]");
  });

  it("throws for an invalid run id or date without writing", () => {
    expect(() => writeReport(input({ runId: "..." }), { reportsDir: dir })).toThrow(/Invalid run id/);
    expect(() => writeReport(input({ date: "tomorrow" }), { reportsDir: dir })).toThrow(/Invalid report date/);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("What the team remembered", () => {
  const flaky: MemoryFact = { id: "m1", package: "express", kind: "flaky", text: "express: tests are flaky in shop", at: "2026-12-01T00:00:00.000Z" };
  const peer: MemoryFact = { id: "m2", package: "react-dom", kind: "peer", text: "react-dom needs a peer upgrade of react", at: "2026-12-02T00:00:00.000Z" };

  function section(text: string): string {
    const start = text.indexOf("## What the team remembered");
    return start < 0 ? "" : text.slice(start, text.indexOf("## Run summary"));
  }

  it("lists the memories added and used, an added one once, before the run summary", () => {
    const text = renderReport(input(), "2026-12-18", { added: [flaky], used: [flaky, peer] });
    const listed = section(text);
    expect(listed).toContain("- express: tests are flaky in shop (new)");
    expect(listed).toContain("- react-dom needs a peer upgrade of react (used)");
    expect(listed.match(/express: tests are flaky/g)).toHaveLength(1);
    expect(listed).toContain("hints, not facts");
  });

  it("says so when nothing was remembered or used", () => {
    expect(section(renderReport(input(), "2026-12-18", { added: [], used: [] }))).toContain("Nothing new was remembered or used.");
  });

  it("caps the list and counts the rest", () => {
    const many = Array.from({ length: MAX_REPORTED_MEMORIES + 3 }, (_, n) => ({ ...flaky, id: `m${n}`, text: `fact ${n}` }));
    const listed = section(renderReport(input(), "2026-12-18", { added: many, used: [] }));
    expect(listed.match(/\(new\)/g)).toHaveLength(MAX_REPORTED_MEMORIES);
    expect(listed).toContain("- and 3 more");
  });

  it("keeps the report as it was when no memory is given", () => {
    expect(renderReport(input(), "2026-12-18")).not.toContain("What the team remembered");
  });

  it("writes the section from the notes at the time of writing, redacted", () => {
    let notes: MemoryNotes = { added: [], used: [] };
    const reportTool = createReportTool({ reportsDir: dir, memories: () => notes });
    notes = { added: [{ ...flaky, text: `leaked token=hunter2value ${FAKE_KEY}` }], used: [peer] };
    const text = readFileSync(writeReport(input(), { reportsDir: dir, memories: () => notes }).path, "utf8");

    expect(reportTool.name).toBe("write_report");
    expect(text).toContain("- react-dom needs a peer upgrade of react (used)");
    expect(text).not.toContain("hunter2value");
    expect(text).not.toContain(FAKE_KEY);
  });

  it("keeps a memory on one line", () => {
    const text = renderReport(input(), "2026-12-18", { added: [{ ...flaky, text: "a | b\nc" }], used: [] });
    expect(section(text)).toContain("- a \\| b c (new)");
  });
});

describe("write_report tool", () => {
  it("is registered with a strict input schema", () => {
    expect(writeReportTool.name).toBe("write_report");
    const schema = writeReportTool.inputSchema as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, unknown>;
    };
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort((a, b) => a.localeCompare(b))).toEqual(["jobs", "runId", "summary"]);
    expect(Object.keys(schema.properties).sort((a, b) => a.localeCompare(b))).toEqual(["date", "jobs", "runId", "summary"]);
    expect(DEFAULT_REPORTS_DIR).toBe("reports");
  });

  it("is annotated low risk, idempotent and not destructive", () => {
    expect(writeReportTool.annotations).toMatchObject({ risk: "low", destructive: false, idempotent: true });
  });

  it("writes the report when executed", async () => {
    const reportTool = createReportTool({ reportsDir: dir });
    const result = await reportTool.execute(input(), {} as never);
    expect(path.dirname(result.path)).toBe(dir);
    expect(readFileSync(result.path, "utf8")).toContain("## Run summary");
  });
});
