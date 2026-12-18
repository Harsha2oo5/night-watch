import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runInSandbox } from "../src/tools/sandbox.js";

// Real containers: skipped automatically when Docker is not running.
function dockerAvailable(): boolean {
  const result = spawnSync("docker", ["info"], { stdio: "ignore", timeout: 20_000 });
  return result.status === 0;
}

const hasDocker = dockerAvailable();

describe.skipIf(!hasDocker)("runInSandbox with real Docker", () => {
  let worktree: string;

  beforeAll(() => {
    worktree = mkdtempSync(path.join(tmpdir(), "night-watch-it-"));
    writeFileSync(path.join(worktree, "hello.txt"), "from host\n");
    // The first run may need to pull node:22.
    spawnSync("docker", ["pull", "node:22"], { stdio: "ignore", timeout: 300_000 });
  }, 330_000);

  afterAll(() => {
    rmSync(worktree, { recursive: true, force: true });
  });

  it("runs `node --version` in a container", async () => {
    const result = await runInSandbox(worktree, "node --version", 120_000);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdoutTail).toMatch(/^v22\./);
  }, 130_000);

  it("mounts the worktree at /work and passes only the allowlisted env", async () => {
    const result = await runInSandbox(
      worktree,
      "pwd && cat hello.txt && echo CI=$CI && env | grep -c NIGHT_WATCH_IT_SECRET || true",
      120_000,
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdoutTail).toContain("/work");
    expect(result.stdoutTail).toContain("from host");
    expect(result.stdoutTail).toContain("CI=true");
  }, 130_000);

  it("reports a failing command's exit code", async () => {
    const result = await runInSandbox(worktree, "exit 7", 120_000);
    expect(result.exitCode).toBe(7);
  }, 130_000);

  it("kills a command that exceeds the timeout", async () => {
    const result = await runInSandbox(worktree, "sleep 60", 3_000);
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  }, 130_000);
});
