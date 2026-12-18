// Deterministic verdict rules (docs/ARCHITECTURE.md, section 8). The Reviewer's model makes
// the final call, but these rules set a floor it cannot go below. Pure: no I/O, no clock.
import type { SecurityInfo } from "./tools/scan.js";
import type { Jump } from "./tools/semver.js";

/** Ordered from least to most strict; the index is the strictness. */
export const VERDICTS = ["safe", "review", "broken"] as const;
export type Verdict = (typeof VERDICTS)[number];

/**
 * How the tests went: `pass` on the first run, `flaky` when the first run failed and the
 * re-run passed, `fail` when both runs failed.
 */
export type TestOutcome = "pass" | "flaky" | "fail";
export type TestResult = { outcome: TestOutcome };

export const RULE_IDS = [
  "tests-failed",
  "major-jump",
  "breaking-changelog",
  "security-fix",
  "flaky-test",
  "clean-pass",
] as const;
export type RuleId = (typeof RULE_IDS)[number];

/** Everything the rules look at, already in the shape the earlier tools produce. */
export type RuleInput = {
  testResult: TestResult;
  jump: Jump;
  security: SecurityInfo | null;
  /** `breakingFlags` of the changelog result. */
  changelogFlags: readonly string[];
};

type Rule = {
  id: RuleId;
  /** The least strict verdict the job may get when the rule fires. */
  verdict: Verdict;
  reason: string;
  applies: (input: RuleInput) => boolean;
};

export type FiredRule = { flag: RuleId; verdict: Verdict; reason: string };

export type PreVerdict = {
  /** The minimum verdict: the strictest of the rules that fired. */
  verdict: Verdict;
  /** Ids of the rules that fired, in table order. */
  flags: RuleId[];
  /** The same rules with the reason each one fired. */
  reasons: FiredRule[];
  /** True for a security fix that passed: the report lists it first. */
  listFirst: boolean;
};

function passed(input: RuleInput): boolean {
  return input.testResult.outcome !== "fail";
}

function hasBreakingFlags(input: RuleInput): boolean {
  return input.changelogFlags.length > 0;
}

/**
 * The section 8 table, one entry per behaviour. Every rule that applies fires; the verdict
 * is the strictest of them. A security fix with breaking notes is not a table row, so it
 * takes the stricter `review` from the breaking-changelog rule.
 */
export const RULES: readonly Rule[] = [
  {
    id: "tests-failed",
    verdict: "broken",
    reason: "tests failed on both runs",
    applies: (input) => input.testResult.outcome === "fail",
  },
  {
    id: "major-jump",
    verdict: "review",
    reason: "tests pass but the upgrade is a major version jump",
    applies: (input) => passed(input) && input.jump === "major",
  },
  {
    id: "breaking-changelog",
    verdict: "review",
    reason: "tests pass but the changelog mentions breaking changes",
    applies: (input) => passed(input) && hasBreakingFlags(input),
  },
  {
    id: "security-fix",
    verdict: "safe",
    reason: "the upgrade fixes a security advisory, so it is listed first",
    applies: (input) => passed(input) && input.security !== null,
  },
  {
    id: "flaky-test",
    verdict: "safe",
    reason: "a test failed once and passed on the re-run: flaky test warning",
    applies: (input) => input.testResult.outcome === "flaky",
  },
  {
    id: "clean-pass",
    verdict: "safe",
    reason: "tests pass, patch or minor jump, no breaking changes in the changelog",
    applies: (input) => passed(input) && input.jump !== "major" && !hasBreakingFlags(input),
  },
];

/** 0 for safe, 1 for review, 2 for broken. */
export function strictness(verdict: Verdict): number {
  return VERDICTS.indexOf(verdict);
}

/** The stricter of two verdicts (broken > review > safe). */
export function stricter(a: Verdict, b: Verdict): Verdict {
  return strictness(b) > strictness(a) ? b : a;
}

export function isVerdict(value: unknown): value is Verdict {
  return typeof value === "string" && (VERDICTS as readonly string[]).includes(value);
}

export type FinalVerdict = {
  verdict: Verdict;
  /** Who set the final verdict: the model, or the rules (as a floor or as a fallback). */
  source: "model" | "rules";
  /** Set when the rules replaced the model's verdict, or the model's verdict was unusable. */
  note: string | undefined;
};

/**
 * The final verdict: the model's, but never less strict than the rules (broken > review >
 * safe), so a failing test is always `broken`. A missing or invalid model verdict falls back
 * to the rule verdict, and the note says so.
 */
export function enforceVerdict(modelVerdict: unknown, pre: PreVerdict): FinalVerdict {
  if (!isVerdict(modelVerdict)) {
    return {
      verdict: pre.verdict,
      source: "rules",
      note: `model verdict missing or invalid (${JSON.stringify(modelVerdict) ?? "undefined"}); used rule verdict ${pre.verdict}`,
    };
  }
  if (strictness(modelVerdict) < strictness(pre.verdict)) {
    return {
      verdict: pre.verdict,
      source: "rules",
      note: `model verdict ${modelVerdict} is less strict than the rules; raised to ${pre.verdict}`,
    };
  }
  return { verdict: modelVerdict, source: "model", note: undefined };
}

/** The minimum verdict the rules allow, with the flags and the reason each rule fired. */
export function preVerdict(
  testResult: TestResult,
  jump: Jump,
  security: SecurityInfo | null,
  changelogFlags: readonly string[],
): PreVerdict {
  const input: RuleInput = { testResult, jump, security, changelogFlags };
  const reasons: FiredRule[] = RULES.filter((rule) => rule.applies(input)).map((rule) => ({
    flag: rule.id,
    verdict: rule.verdict,
    reason: rule.reason,
  }));
  return {
    verdict: reasons.reduce<Verdict>((acc, fired) => stricter(acc, fired.verdict), "safe"),
    flags: reasons.map((fired) => fired.flag),
    reasons,
    listFirst: reasons.some((fired) => fired.flag === "security-fix"),
  };
}
