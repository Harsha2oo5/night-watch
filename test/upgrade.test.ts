import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxResult } from "../src/tools/sandbox.js";
import { applyUpgrade, applyUpgradeTool, createUpgradeTool, type RunSandboxFn } from "../src/tools/upgrade.js";

// Real git processes: slow when the whole suite runs in parallel. Raised for this file only.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const GIT_IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...GIT_IDENTITY, ...args], { cwd, encoding: "utf8" }).trim();
}

function manifest(version: string): string {
  return `${JSON.stringify({ name: "target", dependencies: { lodash: version } }, null, 2)}\n`;
}

function sandboxResult(overrides: Partial<SandboxResult> = {}): SandboxResult {
  return { exitCode: 0, durationMs: 5, timedOut: false, stdoutTail: "", stderrTail: "", ...overrides };
}

let repo: string;

beforeEach(() => {
  repo = mkdtempSync(path.join(os.tmpdir(), "night-watch-upgrade-"));
  git(repo, "init", "--quiet");
  writeFileSync(path.join(repo, "package.json"), manifest("^4.17.20"));
  writeFileSync(path.join(repo, "package-lock.json"), '{"lockfileVersion":3,"v":"old"}\n');
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "initial");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A sandbox stand-in that does what a successful `npm install lodash@4.17.21` does to the files. */
function successfulInstall(): ReturnType<typeof vi.fn<RunSandboxFn>> {
  return vi.fn<RunSandboxFn>(async (worktreePath) => {
    writeFileSync(path.join(worktreePath, "package.json"), manifest("^4.17.21"));
    writeFileSync(path.join(worktreePath, "package-lock.json"), '{"lockfileVersion":3,"v":"new"}\n');
    return sandboxResult({ stdoutTail: "added 1 package" });
  });
}

describe("applyUpgrade", () => {
  it("installs in the sandbox and commits package.json and the lockfile", async () => {
    const runSandbox = successfulInstall();
    const before = git(repo, "rev-parse", "HEAD");

    const result = await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox });

    expect(runSandbox).toHaveBeenCalledTimes(1);
    expect(runSandbox.mock.calls[0]?.[0]).toBe(repo);
    expect(runSandbox.mock.calls[0]?.[1]).toBe("npm install 'lodash@4.17.21' --save-exact=false");
    expect(result).toMatchObject({ ok: true, message: "night-watch: lodash 4.17.20 → 4.17.21" });
    expect(git(repo, "log", "-1", "--format=%s")).toBe("night-watch: lodash 4.17.20 → 4.17.21");
    expect(git(repo, "rev-parse", "HEAD")).not.toBe(before);
    expect(git(repo, "show", "--name-only", "--format=", "HEAD").split(/\r?\n/).sort()).toEqual([
      "package-lock.json",
      "package.json",
    ]);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(readFileSync(path.join(repo, "package.json"), "utf8")).toContain("^4.17.21");
  });

  it("does nothing when the branch already has the upgrade commit", async () => {
    await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox: successfulInstall() });
    // Put package.json back so only the commit message shows the upgrade was done.
    writeFileSync(path.join(repo, "package.json"), manifest("^4.17.20"));
    git(repo, "commit", "--quiet", "-am", "revert manifest");
    const runSandbox = vi.fn<RunSandboxFn>();
    const head = git(repo, "rev-parse", "HEAD");

    const result = await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox });

    expect(result).toEqual({ alreadyApplied: true });
    expect(runSandbox).not.toHaveBeenCalled();
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  it("does nothing when package.json already lists the version", async () => {
    writeFileSync(path.join(repo, "package.json"), manifest("~4.17.21"));
    git(repo, "commit", "--quiet", "-am", "manual bump");
    const runSandbox = vi.fn<RunSandboxFn>();
    const head = git(repo, "rev-parse", "HEAD");

    const result = await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox });

    expect(result).toEqual({ alreadyApplied: true });
    expect(runSandbox).not.toHaveBeenCalled();
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  it("is a no-op the second time it runs", async () => {
    const runSandbox = successfulInstall();
    await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox });
    const head = git(repo, "rev-parse", "HEAD");

    const again = await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox });

    expect(again).toEqual({ alreadyApplied: true });
    expect(runSandbox).toHaveBeenCalledTimes(1);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  it("reports already applied when npm changed nothing to commit", async () => {
    const runSandbox = vi.fn<RunSandboxFn>(async () => sandboxResult());
    const head = git(repo, "rev-parse", "HEAD");

    const result = await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox });

    expect(result).toEqual({ alreadyApplied: true });
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  it("skips, without throwing, on a peer dependency conflict", async () => {
    const runSandbox = vi.fn<RunSandboxFn>(async () =>
      sandboxResult({ exitCode: 1, stderrTail: "npm error code ERESOLVE\nnpm error Could not resolve dependency" }),
    );
    const head = git(repo, "rev-parse", "HEAD");

    const result = await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox });

    expect(result).toMatchObject({ skipped: true });
    expect((result as { reason: string }).reason).toContain("ERESOLVE");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  it("returns ok:false with a short redacted tail for any other npm failure", async () => {
    const noise = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
    const runSandbox = vi.fn<RunSandboxFn>(async () =>
      sandboxResult({ exitCode: 1, stderrTail: `${noise}\nnpm error 404 Not Found\nNPM_TOKEN=abc123secret` }),
    );

    const result = await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox });

    expect(result).toMatchObject({ ok: false });
    const reason = (result as { reason: string }).reason;
    expect(reason).toContain("code 1");
    expect(reason).toContain("404 Not Found");
    expect(reason).not.toContain("abc123secret");
    expect(reason).not.toContain("line 0\n");
    expect(reason.length).toBeLessThan(1_200);
  });

  it("returns ok:false when the install times out, even if ERESOLVE was printed", async () => {
    const runSandbox = vi.fn<RunSandboxFn>(async () =>
      sandboxResult({ exitCode: -1, timedOut: true, stderrTail: "ERESOLVE" }),
    );

    const result = await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox, timeoutMs: 5_000 });

    expect(result).toEqual({ ok: false, reason: "npm install timed out after 5s" });
  });

  it("returns ok:false for an invalid job id and for a missing package.json, without running npm", async () => {
    const runSandbox = vi.fn<RunSandboxFn>();
    const invalid = await applyUpgrade({ jobId: "no-version", worktreePath: repo, runSandbox });
    expect(invalid).toMatchObject({ ok: false });
    expect((invalid as { reason: string }).reason).toMatch(/Invalid job id/);

    const empty = mkdtempSync(path.join(os.tmpdir(), "night-watch-upgrade-empty-"));
    try {
      const missing = await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: empty, runSandbox });
      expect(missing).toMatchObject({ ok: false });
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
    expect(runSandbox).not.toHaveBeenCalled();
  });

  it("returns ok:false when git cannot commit", async () => {
    const runSandbox = vi.fn<RunSandboxFn>(async (worktreePath) => {
      writeFileSync(path.join(worktreePath, "package.json"), manifest("^4.17.21"));
      rmSync(path.join(worktreePath, ".git"), { recursive: true, force: true });
      return sandboxResult();
    });

    const result = await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox });

    expect(result).toMatchObject({ ok: false });
  });

  it("falls back to 'unknown' as the old version for a package that is not a direct dependency", async () => {
    const runSandbox = vi.fn<RunSandboxFn>(async (worktreePath) => {
      writeFileSync(
        path.join(worktreePath, "package.json"),
        `${JSON.stringify({ name: "target", dependencies: { lodash: "^4.17.20", ms: "^2.1.3" } }, null, 2)}\n`,
      );
      return sandboxResult();
    });

    const result = await applyUpgrade({ jobId: "ms@2.1.3", worktreePath: repo, runSandbox });
    expect(result).toMatchObject({ ok: true, message: "night-watch: ms unknown → 2.1.3" });
    expect(runSandbox).toHaveBeenCalledTimes(1);
    expect(git(repo, "log", "-1", "--format=%s")).toBe("night-watch: ms unknown → 2.1.3");
  });

  it("commits with a fallback identity when none is configured", async () => {
    // Isolate from the user's global git config so no identity is found.
    const empty = path.join(repo, "..", `empty-gitconfig-${path.basename(repo)}`);
    writeFileSync(empty, "");
    const saved = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
    process.env.GIT_CONFIG_GLOBAL = empty;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    try {
      const result = await applyUpgrade({ jobId: "lodash@4.17.21", worktreePath: repo, runSandbox: successfulInstall() });
      expect(result).toMatchObject({ ok: true });
      expect(git(repo, "log", "-1", "--format=%an")).toBe("Night Watch");
    } finally {
      restoreEnv("GIT_CONFIG_GLOBAL", saved.global);
      restoreEnv("GIT_CONFIG_NOSYSTEM", saved.system);
      rmSync(empty, { force: true });
    }
  });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

describe("apply_upgrade tool", () => {
  it("is registered with a strict input schema and is idempotent", () => {
    expect(applyUpgradeTool.name).toBe("apply_upgrade");
    const schema = applyUpgradeTool.inputSchema as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, { type: string }>;
    };
    expect([...schema.required].sort()).toEqual(["jobId", "worktreePath"]);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual(["jobId", "worktreePath"]);
    expect(applyUpgradeTool.annotations).toMatchObject({ idempotent: true, destructive: false, readOnly: false });
  });

  it("upgrades and commits through the tool", async () => {
    const upgradeTool = createUpgradeTool({ runSandbox: successfulInstall() });

    const result = await upgradeTool.execute({ jobId: "lodash@4.17.21", worktreePath: repo }, {} as never);

    expect(result).toMatchObject({ ok: true, message: "night-watch: lodash 4.17.20 → 4.17.21" });
  });
});
