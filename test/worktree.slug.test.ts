import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { MAX_SLUG_LENGTH, branchName, jobSlug, parseJobId } from "../src/tools/worktree.js";

// Spawns `git check-ref-format` per case: slow when the whole suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 });

function isValidRef(name: string): boolean {
  try {
    execFileSync("git", ["check-ref-format", `refs/heads/${name}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("parseJobId", () => {
  it("splits a plain package", () => {
    expect(parseJobId("lodash@4.17.21")).toEqual({ pkg: "lodash", toVersion: "4.17.21" });
  });

  it("keeps the scope of a scoped package", () => {
    expect(parseJobId("@types/node@22.1.0")).toEqual({ pkg: "@types/node", toVersion: "22.1.0" });
  });

  it("accepts prerelease and build versions", () => {
    expect(parseJobId("pkg@2.0.0-rc.1+build.5").toVersion).toBe("2.0.0-rc.1+build.5");
  });

  it.each(["lodash", "@types/node", "@4.0.0", "lodash@", "", "a b@1.0.0", "../x@1.0.0", "a/b/c@1.0.0", "pkg@1 0"])(
    "rejects %j",
    (jobId) => {
      expect(() => parseJobId(jobId)).toThrow(/Invalid job id/);
    },
  );
});

describe("jobSlug and branchName", () => {
  it("builds a plain slug and branch", () => {
    expect(jobSlug("lodash@4.17.21")).toBe("lodash-4.17.21");
    expect(branchName("lodash@4.17.21")).toBe("night-watch/lodash-4.17.21");
  });

  it("flattens a scoped package", () => {
    expect(jobSlug("@types/node@22.1.0")).toBe("types-node-22.1.0");
    expect(branchName("@types/node@22.1.0")).toBe("night-watch/types-node-22.1.0");
  });

  it("replaces unsafe characters in the version", () => {
    expect(jobSlug("pkg@1.0.0+build.5")).toBe("pkg-1.0.0-build.5");
  });

  it("never yields path separators, dot-dot, edge dots or a .lock ending", () => {
    const slug = jobSlug("..@1.0.lock");
    expect(slug).not.toMatch(/[\\/]/);
    expect(slug).not.toContain("..");
    expect(slug.startsWith(".")).toBe(false);
    expect(slug.endsWith(".lock")).toBe(false);
    expect(slug).toBe("1.0-lock");
  });

  it("is rejected for an invalid id", () => {
    expect(() => jobSlug("not-a-job")).toThrow(/Invalid job id/);
  });

  it("shortens a very long name and keeps different long names apart", () => {
    const long = "a".repeat(120);
    const first = jobSlug(`${long}@1.0.0`);
    const second = jobSlug(`${long}@1.0.1`);
    expect(first.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(first).not.toBe(second);
    expect(first).toBe(jobSlug(`${long}@1.0.0`));
  });

  it.each(["lodash@4.17.21", "@types/node@22.1.0", "..@1.0.lock", "pkg@1.0.0+build.5", `${"b".repeat(150)}@2.0.0`])(
    "gives a branch name git accepts for %j",
    (jobId) => {
      expect(isValidRef(branchName(jobId))).toBe(true);
    },
  );
});
