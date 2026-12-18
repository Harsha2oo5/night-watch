import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  capJobs,
  filterFinished,
  mergeJobs,
  parseAudit,
  parseOutdated,
  planJobs,
  rankJobs,
  type OutdatedPackage,
  type ScanJob,
  type SecurityInfo,
} from "../src/tools/scan.js";

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/scan/${name}`, import.meta.url), "utf8");
}

function recordedOutdated(): OutdatedPackage[] {
  const parsed = parseOutdated(fixture("outdated.json"));
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.value.packages;
}

function recordedAudit(): Map<string, SecurityInfo> {
  const parsed = parseAudit(fixture("audit.json"));
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.value;
}

function job(pkg: string, jump: ScanJob["jump"], severity?: SecurityInfo["severity"]): ScanJob {
  return {
    jobId: `${pkg}@2.0.0`,
    pkg,
    fromVersion: "1.0.0",
    toVersion: "2.0.0",
    jump,
    security: severity === undefined ? null : { severity, advisoryIds: [] },
  };
}

const SHA = "a".repeat(40);

describe("mergeJobs", () => {
  it("builds one job per outdated package, using npm's latest as the target", () => {
    const { jobs, warnings } = mergeJobs(recordedOutdated(), recordedAudit());
    expect(warnings).toEqual([]);
    expect(jobs).toHaveLength(8);
    expect(jobs.find((j) => j.pkg === "lodash")).toEqual({
      jobId: "lodash@4.17.21",
      pkg: "lodash",
      fromVersion: "4.17.15",
      toVersion: "4.17.21",
      jump: "patch",
      security: { severity: "high", advisoryIds: ["GHSA-35jh-r3h4-6jhm", "GHSA-p6mc-m468-83gw"] },
    });
  });

  it("covers every jump type", () => {
    const jumps = Object.fromEntries(mergeJobs(recordedOutdated(), recordedAudit()).jobs.map((j) => [j.pkg, j.jump]));
    expect(jumps).toMatchObject({
      dayjs: "patch",
      lodash: "patch",
      axios: "minor",
      typescript: "minor",
      express: "major",
      uuid: "major",
      vitest: "major",
    });
  });

  it("sets security to null for packages the audit does not list", () => {
    const { jobs } = mergeJobs(recordedOutdated(), recordedAudit());
    expect(jobs.find((j) => j.pkg === "dayjs")?.security).toBeNull();
    expect(jobs.find((j) => j.pkg === "axios")?.security).toEqual({
      severity: "moderate",
      advisoryIds: ["GHSA-wf5p-g6vw-rhxx"],
    });
  });

  it("ignores vulnerable packages that are not outdated", () => {
    const { jobs } = mergeJobs(recordedOutdated(), recordedAudit());
    expect(jobs.map((j) => j.pkg)).not.toContain("cross-spawn");
    expect(jobs.map((j) => j.pkg)).not.toContain("body-parser");
  });

  it("falls back to the wanted version when the package is not installed", () => {
    const rimraf = mergeJobs(recordedOutdated(), new Map()).jobs.find((j) => j.pkg === "rimraf");
    expect(rimraf).toMatchObject({ fromVersion: "5.0.10", toVersion: "6.0.1", jump: "major" });
  });

  it("copies the audit data, so a job cannot change the parsed report", () => {
    const audit = recordedAudit();
    const lodash = mergeJobs(recordedOutdated(), audit).jobs.find((j) => j.pkg === "lodash");
    lodash?.security?.advisoryIds.push("changed");
    expect(audit.get("lodash")?.advisoryIds).not.toContain("changed");
  });

  it("drops packages with nothing to upgrade to, and warns", () => {
    const outdated: OutdatedPackage[] = [
      { pkg: "same", current: "1.0.0", wanted: "1.0.0", latest: "1.0.0" },
      { pkg: "newer", current: "2.0.0-rc.2", wanted: "2.0.0-rc.2", latest: "1.9.0" },
      { pkg: "linked", current: "1.0.0", wanted: "1.0.0", latest: "linked" },
      { pkg: "unknown", current: undefined, wanted: undefined, latest: "2.0.0" },
      { pkg: "ok", current: "1.0.0", wanted: "1.0.0", latest: "1.0.1" },
    ];
    const { jobs, warnings } = mergeJobs(outdated, new Map());
    expect(jobs.map((j) => j.jobId)).toEqual(["ok@1.0.1"]);
    expect(warnings).toHaveLength(4);
    expect(warnings[0]).toMatch(/^same: no upgrade from 1\.0\.0 to 1\.0\.0/);
    expect(warnings[3]).toMatch(/^unknown: no upgrade from unknown to 2\.0\.0/);
  });

  it("returns nothing for nothing", () => {
    expect(mergeJobs([], new Map())).toEqual({ jobs: [], warnings: [] });
  });
});

describe("rankJobs", () => {
  it("puts security severity first: critical > high > moderate > low > none", () => {
    const ranked = rankJobs([
      job("none", "patch"),
      job("low", "patch", "low"),
      job("moderate", "patch", "moderate"),
      job("critical", "major", "critical"),
      job("high", "patch", "high"),
    ]);
    expect(ranked.map((j) => j.pkg)).toEqual(["critical", "high", "moderate", "low", "none"]);
  });

  it("orders by jump within the same severity: patch < minor < major", () => {
    const ranked = rankJobs([
      job("c", "major", "high"),
      job("a", "patch", "high"),
      job("b", "minor", "high"),
      job("z", "major"),
      job("y", "patch"),
    ]);
    expect(ranked.map((j) => j.pkg)).toEqual(["a", "b", "c", "y", "z"]);
  });

  it("breaks the remaining ties by package name, whatever the input order", () => {
    const names = ["delta", "alpha", "Charlie", "bravo"];
    const forward = rankJobs(names.map((n) => job(n, "minor")));
    const backward = rankJobs([...names].reverse().map((n) => job(n, "minor")));
    expect(forward.map((j) => j.pkg)).toEqual(["Charlie", "alpha", "bravo", "delta"]);
    expect(backward).toEqual(forward);
  });

  it("returns a new array and leaves the input alone", () => {
    const input = [job("b", "patch"), job("a", "patch")];
    const ranked = rankJobs(input);
    expect(ranked).not.toBe(input);
    expect(input.map((j) => j.pkg)).toEqual(["b", "a"]);
  });

  it("ranks the recorded fixture", () => {
    const ranked = rankJobs(mergeJobs(recordedOutdated(), recordedAudit()).jobs);
    expect(ranked.map((j) => j.jobId)).toEqual([
      "lodash@4.17.21",
      "express@5.1.0",
      "axios@1.13.2",
      "dayjs@1.11.13",
      "typescript@5.9.3",
      "rimraf@6.0.1",
      "uuid@13.0.0",
      "vitest@3.2.4",
    ]);
  });
});

describe("filterFinished and capJobs", () => {
  const jobs = [job("a", "patch"), job("b", "patch"), job("c", "patch")];

  it("drops jobs the ledger holds for this base commit, and keeps the order", () => {
    const held = new Set([`b@2.0.0#${SHA}`, `c@2.0.0#${"b".repeat(40)}`]);
    const ledger = { has: (jobId: string, sha: string) => held.has(`${jobId}#${sha}`) };
    expect(filterFinished(jobs, SHA, ledger).map((j) => j.pkg)).toEqual(["a", "c"]);
  });

  it("keeps everything when the ledger is empty", () => {
    expect(filterFinished(jobs, SHA, { has: () => false })).toEqual(jobs);
  });

  it("caps the list at max", () => {
    expect(capJobs(jobs, 2).map((j) => j.pkg)).toEqual(["a", "b"]);
    expect(capJobs(jobs, 10)).toEqual(jobs);
    expect(capJobs(jobs, 0)).toEqual([]);
    expect(capJobs(jobs, -3)).toEqual([]);
  });
});

describe("planJobs", () => {
  it("merges, ranks, drops finished jobs, caps, and counts what it dropped", () => {
    const finished = new Set([`express@5.1.0#${SHA}`]);
    const plan = planJobs({
      outdated: recordedOutdated(),
      audit: recordedAudit(),
      baseSha: SHA,
      ledger: { has: (jobId, sha) => finished.has(`${jobId}#${sha}`) },
      maxJobs: 3,
    });
    expect(plan.jobs.map((j) => j.jobId)).toEqual(["lodash@4.17.21", "axios@1.13.2", "dayjs@1.11.13"]);
    expect(plan).toMatchObject({ candidates: 8, alreadyDone: 1, cutByCap: 4, warnings: [] });
  });
});
