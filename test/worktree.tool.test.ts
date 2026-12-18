import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWorktreeTool, prepareWorktree, prepareWorktreeTool } from "../src/tools/worktree.js";

// Real git processes: slow when the whole suite runs in parallel. Raised for this file only.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const GIT_IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...GIT_IDENTITY, ...args], { cwd, encoding: "utf8" }).trim();
}

let root: string;
let repo: string;
let baseSha: string;

// Every test works in its own work folder under `root`; the repository is shared and never changes.
beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "night-watch-worktree-"));
  repo = path.join(root, "target");
  mkdirSync(repo);
  git(repo, "init", "--quiet");
  writeFileSync(path.join(repo, "package.json"), '{"name":"target"}\n');
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "initial");
  baseSha = git(repo, "rev-parse", "HEAD");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function workDirFor(name: string): string {
  return path.join(root, `work-${name}`);
}

describe("prepareWorktree", () => {
  it("creates a worktree on a new branch at the base commit", async () => {
    const workDir = workDirFor("fresh");
    const result = await prepareWorktree({ jobId: "lodash@4.17.21", targetRepo: repo, workDir });

    expect(result.baseSha).toBe(baseSha);
    expect(result.branch).toBe("night-watch/lodash-4.17.21");
    expect(result.worktreePath).toBe(path.join(workDir, "lodash-4.17.21"));
    expect(readFileSync(path.join(result.worktreePath, "package.json"), "utf8")).toContain("target");
    expect(git(result.worktreePath, "rev-parse", "--abbrev-ref", "HEAD")).toBe(result.branch);
    expect(git(result.worktreePath, "rev-parse", "HEAD")).toBe(baseSha);
    expect(git(repo, "branch", "--list", result.branch)).toContain(result.branch);
    // The target's own checkout is untouched.
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).not.toBe(result.branch);
  });

  it("comes back clean when re-run after the worktree was dirtied", async () => {
    const workDir = workDirFor("rerun");
    const first = await prepareWorktree({ jobId: "express@5.1.0", targetRepo: repo, workDir });
    const wt = first.worktreePath;

    // Dirty it every way a failed job can: edited, new, ignored, committed and staged files.
    writeFileSync(path.join(wt, "package.json"), '{"name":"changed"}\n');
    writeFileSync(path.join(wt, "untracked.txt"), "x");
    mkdirSync(path.join(wt, "node_modules"));
    writeFileSync(path.join(wt, "node_modules", "dep.js"), "x");
    writeFileSync(path.join(wt, "committed.txt"), "x");
    git(wt, "add", "committed.txt");
    git(wt, "commit", "--quiet", "-m", "upgrade");
    writeFileSync(path.join(wt, "staged.txt"), "x");
    git(wt, "add", "staged.txt");
    expect(git(wt, "rev-parse", "HEAD")).not.toBe(baseSha);

    const second = await prepareWorktree({ jobId: "express@5.1.0", targetRepo: repo, workDir });

    expect(second).toEqual(first);
    expect(git(wt, "status", "--porcelain", "--ignored")).toBe("");
    expect(git(wt, "rev-parse", "HEAD")).toBe(baseSha);
    expect(git(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe(first.branch);
    expect(readFileSync(path.join(wt, "package.json"), "utf8")).toContain("target");
    expect(existsSync(path.join(wt, "untracked.txt"))).toBe(false);
    expect(existsSync(path.join(wt, "node_modules"))).toBe(false);
  });

  it("puts a worktree that was left on another branch back on the job's branch", async () => {
    const workDir = workDirFor("otherbranch");
    const first = await prepareWorktree({ jobId: "chalk@5.4.0", targetRepo: repo, workDir });
    git(first.worktreePath, "checkout", "--quiet", "--detach");

    const second = await prepareWorktree({ jobId: "chalk@5.4.0", targetRepo: repo, workDir });

    expect(second).toEqual(first);
    expect(git(second.worktreePath, "rev-parse", "--abbrev-ref", "HEAD")).toBe(first.branch);
  });

  it("handles a scoped package name", async () => {
    const workDir = workDirFor("scoped");
    const result = await prepareWorktree({ jobId: "@types/node@22.1.0", targetRepo: repo, workDir });

    expect(result.branch).toBe("night-watch/types-node-22.1.0");
    expect(result.worktreePath).toBe(path.join(workDir, "types-node-22.1.0"));
    expect(existsSync(path.join(result.worktreePath, "package.json"))).toBe(true);
    expect(git(result.worktreePath, "rev-parse", "--abbrev-ref", "HEAD")).toBe(result.branch);
  });

  it("recreates a worktree whose folder was deleted, reusing the branch", async () => {
    const workDir = workDirFor("deleted");
    const first = await prepareWorktree({ jobId: "debug@4.4.0", targetRepo: repo, workDir });
    rmSync(first.worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

    const second = await prepareWorktree({ jobId: "debug@4.4.0", targetRepo: repo, workDir });

    expect(second).toEqual(first);
    expect(git(second.worktreePath, "rev-parse", "HEAD")).toBe(baseSha);
  });

  it("starts the branch at the base commit even when an old branch of that name is elsewhere", async () => {
    const workDir = workDirFor("stalebranch");
    git(repo, "branch", "night-watch/semver-7.6.0", baseSha);
    writeFileSync(path.join(repo, "later.txt"), "x");
    git(repo, "add", "later.txt");
    git(repo, "commit", "--quiet", "-m", "later");
    const newBase = git(repo, "rev-parse", "HEAD");
    try {
      const result = await prepareWorktree({ jobId: "semver@7.6.0", targetRepo: repo, workDir });
      expect(result.baseSha).toBe(newBase);
      expect(git(result.worktreePath, "rev-parse", "HEAD")).toBe(newBase);
    } finally {
      git(repo, "reset", "--quiet", "--hard", baseSha);
    }
  });

  it("uses the base commit it is given by the reader", async () => {
    const workDir = workDirFor("reader");
    const result = await prepareWorktree({
      jobId: "ms@2.1.3",
      targetRepo: repo,
      workDir,
      readBaseSha: () => Promise.resolve(baseSha),
    });
    expect(result.baseSha).toBe(baseSha);
  });

  it("refuses a folder that exists but is not a worktree of the target", async () => {
    const workDir = workDirFor("foreign");
    mkdirSync(path.join(workDir, "kept-1.0.0"), { recursive: true });
    writeFileSync(path.join(workDir, "kept-1.0.0", "mine.txt"), "keep me");

    await expect(prepareWorktree({ jobId: "kept@1.0.0", targetRepo: repo, workDir })).rejects.toThrow(
      /not a git worktree/,
    );
    expect(readFileSync(path.join(workDir, "kept-1.0.0", "mine.txt"), "utf8")).toBe("keep me");
  });

  it("rejects an invalid job id before touching git", async () => {
    await expect(
      prepareWorktree({ jobId: "no-version", targetRepo: repo, workDir: workDirFor("invalid") }),
    ).rejects.toThrow(/Invalid job id/);
    expect(existsSync(workDirFor("invalid"))).toBe(false);
  });

  it("reports a git failure with git's own message", async () => {
    const notARepo = path.join(root, "plain-folder");
    mkdirSync(notARepo, { recursive: true });
    await expect(
      prepareWorktree({
        jobId: "ms@2.1.3",
        targetRepo: notARepo,
        workDir: workDirFor("broken"),
        readBaseSha: () => Promise.resolve(baseSha),
      }),
    ).rejects.toThrow(/git worktree prune failed: .*not a git repository/i);
  });
});

describe("prepare_worktree tool", () => {
  it("is registered with a strict input schema and is idempotent", () => {
    expect(prepareWorktreeTool.name).toBe("prepare_worktree");
    const schema = prepareWorktreeTool.inputSchema as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, { type: string }>;
    };
    expect(schema.required).toEqual(["jobId"]);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toEqual(["jobId"]);
    expect(prepareWorktreeTool.annotations).toMatchObject({ idempotent: true, readOnly: false, openWorld: false });
  });

  it("prepares a worktree of the configured target", async () => {
    const workDir = workDirFor("tool");
    const worktreeTool = createWorktreeTool({ loadSettings: () => ({ targetRepo: repo }), workDir });

    const result = await worktreeTool.execute({ jobId: "kleur@4.1.5" }, {} as never);

    expect(result).toEqual({
      worktreePath: path.join(workDir, "kleur-4.1.5"),
      branch: "night-watch/kleur-4.1.5",
      baseSha,
    });
  });
});
