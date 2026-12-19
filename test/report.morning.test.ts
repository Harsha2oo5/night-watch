import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemoryFact } from "../src/core/memory.js";
import {
  MAX_REPORTED_MEMORIES,
  morningFileName,
  morningHeadline,
  renderMorningReport,
  writeMorningReport,
  type ReportInput,
  type ReportJob,
} from "../src/tools/report.js";

const FAKE_KEY = `gsk_${"a1B2c3D4".repeat(4)}`;
const DATE = "2026-12-18";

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

const FLAKY: MemoryFact = { id: "m1", package: "express", kind: "flaky", text: "express: tests are flaky in shop", at: "2026-12-01T00:00:00.000Z" };
const PEER: MemoryFact = { id: "m2", package: "react-dom", kind: "peer", text: "react-dom needs a peer upgrade of react", at: "2026-12-02T00:00:00.000Z" };

/** A realistic night: safe, security, review, broken and skipped jobs, memories, and run stats. */
const FIXTURE: ReportInput = {
  runId: "shift-20261217220000",
  date: DATE,
  jobs: [
    job({ package: "zod", from: "3.23.7", to: "3.23.8", testMs: 41_000, reason: "Tests pass; patch release, no API change", branch: "night-watch/zod-3.23.8" }),
    job({ package: "lodash", from: "4.17.20", to: "4.17.21", testMs: 12_000, securityFix: true, reason: "Fixes CVE-2021-23337; tests pass", branch: "night-watch/lodash-4.17.21" }),
    job({ package: "@types/node", from: "20.11.0", to: "20.11.5", testMs: 95_000, reason: "Types only; tests pass", branch: "night-watch/types-node-20.11.5" }),
    job({
      package: "express",
      from: "4.19.2",
      to: "5.0.0",
      verdict: "review",
      risk: "high",
      reason: "Major version",
      changelog: "# 5.0.0\n- Added a new router\n- **Breaking:** `req.param(name)` was removed; use req.params instead of it in every handler of your app\n- Removed app.del",
      branch: "night-watch/express-5.0.0",
    }),
    job({ package: "chalk", from: "4.1.2", to: "5.3.0", verdict: "review", risk: "medium", reason: "Now ESM only | needs a migration", branch: "night-watch/chalk-5.3.0" }),
    job({ package: "react-dom", from: "18.2.0", to: "19.0.0", verdict: "broken", reason: "peer dependency conflict: react 18 required", failedStep: "npm install" }),
    job({ package: "webpack", from: "5.90.0", to: "5.91.0", verdict: "broken", reason: "tests failed on both runs: build/bundle.test.ts", failedStep: "build/bundle.test.ts > emits a chunk", nextStep: "Check the new splitChunks defaults." }),
    job({ package: "old-lib", from: "0.1.0", to: "0.2.0", verdict: "skipped", reason: "No change to apply", branch: "" }),
  ],
  summary: { jobsDone: 7, unfinished: 2, skipped: 1, durationMs: 8 * 3_600_000, resumes: 1, modelCalls: 143 },
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "night-watch-morning-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function written(input: ReportInput, memories?: () => { added: MemoryFact[]; used: MemoryFact[] }): string {
  const result = writeMorningReport(input, { reportsDir: dir, ...(memories === undefined ? {} : { memories }) });
  return readFileSync(result.path, "utf8");
}

describe("morning report snapshot", () => {
  it("covers every section for a realistic night", async () => {
    const text = written(FIXTURE, () => ({ added: [FLAKY], used: [FLAKY, PEER] }));
    await expect(text).toMatchFileSnapshot("./__snapshots__/morning-report.md");
  });
});

describe("headline", () => {
  it("uses the real counts with correct singular and plural", () => {
    expect(morningHeadline({ safe: 8, review: 3, broken: 2, skipped: 0 })).toBe("8 upgrades safe to merge · 3 need review · 2 broken");
    expect(morningHeadline({ safe: 1, review: 1, broken: 1, skipped: 2 })).toBe("1 upgrade safe to merge · 1 needs review · 1 broken · 2 skipped");
    expect(morningHeadline({ safe: 0, review: 0, broken: 0, skipped: 0 })).toBe("0 upgrades safe to merge · 0 need review · 0 broken");
  });
});

describe("morning report sections", () => {
  const text = renderMorningReport(FIXTURE, DATE, { added: [FLAKY], used: [PEER] });

  it("puts a security fix first in the merge table, marked", () => {
    expect(text.indexOf("**lodash** (security fix)")).toBeLessThan(text.indexOf("@types/node"));
    expect(text.indexOf("@types/node")).toBeLessThan(text.indexOf("| zod"));
    expect(text).toContain("| **lodash** (security fix) | 4.17.20 → 4.17.21 | night-watch/lodash-4.17.21 | 12s | Fixes CVE-2021-23337; tests pass |");
    expect(text).toContain("| 1m 35s |");
  });

  it("quotes one changelog line per package, cut with an ellipsis", () => {
    const row = text.split("\n").find((line) => line.startsWith("| express"));
    expect(row).toBeDefined();
    expect(row).toContain("Breaking: `req.param(name)` was removed");
    expect(row).toContain("…");
    expect(row).not.toContain("Added a new router");
    expect(row).not.toContain("Removed app.del");
  });

  it("falls back to the reason when there is no changelog, and escapes pipes", () => {
    expect(text).toContain("| chalk | Now ESM only \\| needs a migration | medium |");
  });

  it("explains a broken job with a step, a plain cause and a next step", () => {
    expect(text).toContain("| react-dom | npm install | A package it works with needs a matching version. | Upgrade the peer package in the same change. |");
    expect(text).toContain("| webpack | build/bundle.test.ts > emits a chunk |");
    expect(text).toContain("Check the new splitChunks defaults.");
  });

  it("lists the run stats, and flaky tests from the memory", () => {
    expect(text).toContain("- Shift length: 8h 0m");
    expect(text).toContain("- Jobs: 7 done, 1 skipped");
    expect(text).toContain("- Resumes: 1");
    expect(text).toContain("- Model calls: 143");
    expect(text).toContain("- Flaky tests seen: 1");
    expect(text).toContain("- Unfinished jobs carried to the next night: 2");
  });

  it("caps the memory list and counts the rest", () => {
    const many = Array.from({ length: MAX_REPORTED_MEMORIES + 2 }, (_, n) => ({ ...FLAKY, id: `x${n}`, text: `fact ${n}` }));
    const listed = renderMorningReport(FIXTURE, DATE, { added: many, used: [] });
    expect(listed).toContain("- and 2 more");
    expect(listed.match(/\(new\)/g)).toHaveLength(MAX_REPORTED_MEMORIES);
    const long = renderMorningReport(FIXTURE, DATE, { added: [{ ...FLAKY, text: "x".repeat(400) }], used: [] });
    expect(long).toContain(`- ${"x".repeat(119)}… (new)`);
  });
});

describe("morning report for an empty night", () => {
  const text = renderMorningReport({ runId: "shift-1", date: DATE, jobs: [], summary: { jobsDone: 0, unfinished: 0, skipped: 0, durationMs: 5_000 } }, DATE);

  it("keeps each heading with a one-line note and no table", () => {
    expect(text).toContain("**0 upgrades safe to merge · 0 need review · 0 broken**");
    expect(text).toContain("## Merge these now\n\nNothing is safe to merge tonight.");
    expect(text).toContain("## Look at these\n\nNothing needs a second look.");
    expect(text).toContain("## Broken\n\nNothing broke tonight.");
    expect(text).toContain("## What the team remembered\n\nNothing new was remembered or used.");
    expect(text).not.toContain("| Package");
    expect(text).toContain("- Resumes: not tracked");
    expect(text).toContain("- Shift length: 5s");
  });
});

describe("morning report for an all-broken night", () => {
  const jobs = ["a", "b", "c"].map((name) => job({ package: name, verdict: "broken", reason: `${name} failed to compile` }));
  const text = renderMorningReport({ runId: "shift-2", date: DATE, jobs, summary: { jobsDone: 3, unfinished: 0, skipped: 0, durationMs: 60_000 } }, DATE);

  it("shows only the broken table and notes for the other sections", () => {
    expect(text).toContain("**0 upgrades safe to merge · 0 need review · 3 broken**");
    expect(text).toContain("Nothing is safe to merge tonight.");
    expect(text).toContain("Nothing needs a second look.");
    expect(text.match(/\| Package \|/g)).toHaveLength(1);
    expect(text).toContain("| a | a failed to compile | The new version changed its types or build output. | Fix the code the error points to, then retry. |");
  });

  it("gives every kind of failure a plain cause and next step", () => {
    const reasons = ["flaky on both runs", "timed out after 60s", "npm ERESOLVE", "assertion failed"];
    const out = renderMorningReport({ runId: "s", date: DATE, jobs: reasons.map((reason, n) => job({ package: `p${n}`, verdict: "broken", reason })), summary: { jobsDone: 4, unfinished: 0, skipped: 0, durationMs: 0 } }, DATE);
    expect(out).toContain("The tests pass on some runs and fail on others.");
    expect(out).toContain("A step ran out of time.");
    expect(out).toContain("npm could not install the new version.");
    expect(out).toContain("The upgrade changed behaviour the tests rely on.");
  });
});

describe("writeMorningReport", () => {
  it("writes reports/morning-<date>-<shift id>.md once per shift, overwriting only its own file on a repeat", () => {
    const first = writeMorningReport(FIXTURE, { reportsDir: dir });
    const second = writeMorningReport({ ...FIXTURE, summary: { ...FIXTURE.summary, jobsDone: 9 } }, { reportsDir: dir });
    expect(second.path).toBe(path.join(dir, `morning-2026-12-18-${FIXTURE.runId}.md`));
    expect(first.counts).toEqual({ safe: 3, review: 2, broken: 2, skipped: 1 });
    expect(readdirSync(dir)).toEqual([`morning-2026-12-18-${FIXTURE.runId}.md`]);
    expect(readFileSync(second.path, "utf8")).toContain("- Jobs: 9 done");
    expect(second.bytes).toBe(Buffer.byteLength(readFileSync(second.path, "utf8"), "utf8"));
  });

  it("keeps the report of an earlier shift on the same date", () => {
    const early = writeMorningReport({ ...FIXTURE, runId: "shift-20261218010000" }, { reportsDir: dir });
    const earlyText = readFileSync(early.path, "utf8");
    const late = writeMorningReport({ ...FIXTURE, runId: "shift-20261218230000", summary: { ...FIXTURE.summary, jobsDone: 9 } }, { reportsDir: dir });

    expect(path.basename(early.path)).toBe("morning-2026-12-18-shift-20261218010000.md");
    expect(path.basename(late.path)).toBe("morning-2026-12-18-shift-20261218230000.md");
    expect(readdirSync(dir).sort()).toEqual(["morning-2026-12-18-shift-20261218010000.md", "morning-2026-12-18-shift-20261218230000.md"]);
    expect(readFileSync(early.path, "utf8")).toBe(earlyText);
    expect(readFileSync(late.path, "utf8")).toContain("- Jobs: 9 done");
  });

  it("takes the date from the clock when none is given", () => {
    const result = writeMorningReport({ ...FIXTURE, date: undefined, runId: "shift-1" }, { reportsDir: dir, now: () => new Date("2027-01-02T03:04:05Z") });
    expect(path.basename(result.path)).toBe("morning-2027-01-02-shift-1.md");
  });

  it("rejects a bad date without writing", () => {
    expect(() => morningFileName("tomorrow", "shift-1")).toThrow(/Invalid report date/);
    expect(() => writeMorningReport({ ...FIXTURE, date: "tomorrow" }, { reportsDir: dir })).toThrow(/Invalid report date/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("redacts secrets in every section, including memories", () => {
    const secret = { ...FIXTURE, jobs: [job({ reason: `failed with ${FAKE_KEY}`, verdict: "broken", failedStep: "token=hunter2value" })] };
    const text = written(secret, () => ({ added: [{ ...FLAKY, text: `leak ${FAKE_KEY}` }], used: [] }));
    expect(text).not.toContain(FAKE_KEY);
    expect(text).not.toContain("hunter2value");
    expect(text).toContain("[REDACTED]");
  });

  it("does not cut a surrogate pair when it truncates", () => {
    const text = renderMorningReport({ ...FIXTURE, jobs: [job({ reason: `${"a".repeat(58)}😀😀😀` })] }, DATE);
    expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(text).toContain("…");
  });
});
