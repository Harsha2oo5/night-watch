import { describe, expect, it } from "vitest";
import type { SecurityInfo } from "../src/tools/scan.js";
import type { Jump } from "../src/tools/semver.js";
import { preVerdict, type RuleId, type TestOutcome, type Verdict } from "../src/verdict.js";

const SECURITY: SecurityInfo = { severity: "high", advisoryIds: ["GHSA-aaaa-bbbb-cccc"] };

type Row = {
  name: string;
  outcome: TestOutcome;
  jump: Jump;
  security: SecurityInfo | null;
  flags: string[];
  verdict: Verdict;
  fired: RuleId[];
  listFirst: boolean;
};

// One entry per row of the table in docs/ARCHITECTURE.md, section 8 (plus the combinations
// the table leaves open, which take the stricter reading).
const ROWS: Row[] = [
  {
    name: "fail on both runs is broken",
    outcome: "fail",
    jump: "patch",
    security: null,
    flags: [],
    verdict: "broken",
    fired: ["tests-failed"],
    listFirst: false,
  },
  {
    name: "fail on both runs stays broken for a major jump, a security fix and breaking notes",
    outcome: "fail",
    jump: "major",
    security: SECURITY,
    flags: ["breaking"],
    verdict: "broken",
    fired: ["tests-failed"],
    listFirst: false,
  },
  {
    name: "pass with a major jump is review",
    outcome: "pass",
    jump: "major",
    security: null,
    flags: [],
    verdict: "review",
    fired: ["major-jump"],
    listFirst: false,
  },
  {
    name: "pass with a major jump and a security fix is still review",
    outcome: "pass",
    jump: "major",
    security: SECURITY,
    flags: [],
    verdict: "review",
    fired: ["major-jump", "security-fix"],
    listFirst: true,
  },
  {
    name: "pass, minor, security fix, no breaking notes is safe and listed first",
    outcome: "pass",
    jump: "minor",
    security: SECURITY,
    flags: [],
    verdict: "safe",
    fired: ["security-fix", "clean-pass"],
    listFirst: true,
  },
  {
    name: "pass, patch, security fix, no breaking notes is safe and listed first",
    outcome: "pass",
    jump: "patch",
    security: SECURITY,
    flags: [],
    verdict: "safe",
    fired: ["security-fix", "clean-pass"],
    listFirst: true,
  },
  {
    name: "pass, patch, no security fix, breaking notes is review",
    outcome: "pass",
    jump: "patch",
    security: null,
    flags: ["deprecated"],
    verdict: "review",
    fired: ["breaking-changelog"],
    listFirst: false,
  },
  {
    name: "pass, minor, security fix and breaking notes is review (stricter than the table)",
    outcome: "pass",
    jump: "minor",
    security: SECURITY,
    flags: ["breaking", "removed"],
    verdict: "review",
    fired: ["breaking-changelog", "security-fix"],
    listFirst: true,
  },
  {
    name: "pass, minor, no security fix, no breaking notes is safe",
    outcome: "pass",
    jump: "minor",
    security: null,
    flags: [],
    verdict: "safe",
    fired: ["clean-pass"],
    listFirst: false,
  },
  {
    name: "fail once then pass keeps the safe verdict and adds the flaky warning",
    outcome: "flaky",
    jump: "patch",
    security: null,
    flags: [],
    verdict: "safe",
    fired: ["flaky-test", "clean-pass"],
    listFirst: false,
  },
  {
    name: "fail once then pass keeps the review verdict and adds the flaky warning",
    outcome: "flaky",
    jump: "major",
    security: null,
    flags: [],
    verdict: "review",
    fired: ["major-jump", "flaky-test"],
    listFirst: false,
  },
  {
    name: "fail once then pass keeps the review verdict for breaking notes",
    outcome: "flaky",
    jump: "minor",
    security: null,
    flags: ["migration"],
    verdict: "review",
    fired: ["breaking-changelog", "flaky-test"],
    listFirst: false,
  },
];

describe("preVerdict", () => {
  it.each(ROWS)("$name", (row) => {
    const result = preVerdict({ outcome: row.outcome }, row.jump, row.security, row.flags);
    expect(result.verdict).toBe(row.verdict);
    expect([...result.flags].sort((a, b) => a.localeCompare(b))).toEqual(
      [...row.fired].sort((a, b) => a.localeCompare(b)),
    );
    expect(result.listFirst).toBe(row.listFirst);
  });

  it.each(ROWS)("gives a reason for every rule that fired: $name", (row) => {
    const result = preVerdict({ outcome: row.outcome }, row.jump, row.security, row.flags);
    expect(result.reasons.map((fired) => fired.flag)).toEqual(result.flags);
    for (const fired of result.reasons) {
      expect(fired.reason.length).toBeGreaterThan(0);
    }
  });

  it("states the reason of the rule that sets the verdict", () => {
    const result = preVerdict({ outcome: "fail" }, "patch", null, []);
    expect(result.reasons).toEqual([
      { flag: "tests-failed", verdict: "broken", reason: "tests failed on both runs" },
    ]);
  });
});
