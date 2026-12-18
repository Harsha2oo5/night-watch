import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXIT_NOT_RUN,
  TAIL_LINES,
  TailBuffer,
  runInSandbox,
  type SpawnFn,
} from "../src/tools/sandbox.js";

const NAME = "night-watch-test";
const WORKTREE = "C:\\work\\job";

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn((): boolean => {
    process.nextTick(() => this.emit("close", 137));
    return true;
  });

  finish(code: number | null): void {
    this.stdout.end();
    this.stderr.end();
    process.nextTick(() => this.emit("close", code));
  }
}

/** A helper command (kill, rm) that finishes right away. */
function helperChild(): FakeChild {
  const child = new FakeChild();
  child.finish(0);
  return child;
}

interface Harness {
  spawn: SpawnFn;
  calls: string[][];
}

/** The first spawn is the main `docker run`; every later one is a helper that exits at once. */
function harness(main: FakeChild): Harness {
  const calls: string[][] = [];
  const spawn: SpawnFn = (_command, args) => {
    calls.push(args);
    return (calls.length === 1 ? main : helperChild()) as unknown as ChildProcess;
  };
  return { spawn, calls };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TailBuffer", () => {
  it("keeps only the last lines", () => {
    const tail = new TailBuffer(3);
    tail.push("a\nb\nc\nd\ne\n");
    expect(tail.toString()).toBe("c\nd\ne");
  });

  it("joins a line split across chunks and handles CRLF", () => {
    const tail = new TailBuffer(10);
    tail.push("hel");
    tail.push("lo\r\nwor");
    expect(tail.toString()).toBe("hello\nwor");
    tail.push("ld\n");
    expect(tail.toString()).toBe("hello\nworld");
  });

  it("counts an unfinished last line within the limit", () => {
    const tail = new TailBuffer(2);
    tail.push("a\nb\npartial");
    expect(tail.toString()).toBe("b\npartial");
  });
});

describe("runInSandbox", () => {
  it("returns exit code, tails and duration, and removes the container", async () => {
    const main = new FakeChild();
    const { spawn, calls } = harness(main);
    const pending = runInSandbox(WORKTREE, "npm test", 60_000, { spawn, containerName: NAME });
    main.stdout.write("out line\n");
    main.stderr.write("warn line\n");
    main.finish(0);
    const result = await pending;

    expect(result).toMatchObject({
      exitCode: 0,
      timedOut: false,
      stdoutTail: "out line",
      stderrTail: "warn line",
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(calls[0]?.slice(0, 4)).toEqual(["run", "--rm", "--name", NAME]);
    expect(calls[0]?.slice(-3)).toEqual(["sh", "-c", "npm test"]);
    expect(calls[calls.length - 1]).toEqual(["rm", "-f", NAME]);
  });

  it("reports a failing command's exit code", async () => {
    const main = new FakeChild();
    const { spawn } = harness(main);
    const pending = runInSandbox(WORKTREE, "npm test", 60_000, { spawn, containerName: NAME });
    main.finish(3);
    expect((await pending).exitCode).toBe(3);
  });

  it("keeps the last 200 lines of each stream", async () => {
    const main = new FakeChild();
    const { spawn } = harness(main);
    const pending = runInSandbox(WORKTREE, "x", 60_000, { spawn, containerName: NAME });
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`);
    main.stdout.write(`${lines.join("\n")}\n`);
    main.stderr.write(`${lines.join("\n")}\n`);
    main.finish(0);
    const { stdoutTail, stderrTail } = await pending;

    for (const tail of [stdoutTail, stderrTail]) {
      const kept = tail.split("\n");
      expect(kept).toHaveLength(TAIL_LINES);
      expect(kept[0]).toBe("line 301");
      expect(kept[kept.length - 1]).toBe("line 500");
    }
  });

  it("redacts secrets that appear in the output", async () => {
    const main = new FakeChild();
    const { spawn } = harness(main);
    const pending = runInSandbox(WORKTREE, "x", 60_000, { spawn, containerName: NAME });
    main.stdout.write("GROQ_API_KEY=abc123\n");
    main.finish(0);
    const { stdoutTail } = await pending;
    expect(stdoutTail).not.toContain("abc123");
  });

  it("treats a signal exit (null code) as not run", async () => {
    const main = new FakeChild();
    const { spawn } = harness(main);
    const pending = runInSandbox(WORKTREE, "x", 60_000, { spawn, containerName: NAME });
    main.finish(null);
    expect((await pending).exitCode).toBe(EXIT_NOT_RUN);
  });

  it("kills the container on timeout, then removes it", async () => {
    vi.useFakeTimers();
    const main = new FakeChild();
    const { spawn, calls } = harness(main);
    const pending = runInSandbox(WORKTREE, "sleep 999", 5_000, { spawn, containerName: NAME });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(137);
    expect(calls[1]).toEqual(["kill", NAME]);
    expect(main.kill).toHaveBeenCalledOnce();
    expect(calls[calls.length - 1]).toEqual(["rm", "-f", NAME]);
  });

  it("does not kill a command that finishes in time", async () => {
    vi.useFakeTimers();
    const main = new FakeChild();
    const { spawn, calls } = harness(main);
    const pending = runInSandbox(WORKTREE, "x", 5_000, { spawn, containerName: NAME });
    main.finish(0);
    const result = await pending;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(result.timedOut).toBe(false);
    expect(calls.map((c) => c[0])).toEqual(["run", "rm"]);
  });

  it("reports a docker start failure and still cleans up", async () => {
    const main = new FakeChild();
    const { spawn, calls } = harness(main);
    const pending = runInSandbox(WORKTREE, "x", 60_000, { spawn, containerName: NAME });
    process.nextTick(() => main.emit("error", new Error("spawn docker ENOENT")));
    const result = await pending;

    expect(result.exitCode).toBe(EXIT_NOT_RUN);
    expect(result.timedOut).toBe(false);
    expect(result.stderrTail).toContain("spawn docker ENOENT");
    expect(calls[calls.length - 1]).toEqual(["rm", "-f", NAME]);
  });

  it("removes the container even when spawning the run throws", async () => {
    const calls: string[][] = [];
    const spawn: SpawnFn = (_command, args) => {
      calls.push(args);
      if (calls.length === 1) {
        throw new Error("spawn exploded");
      }
      return helperChild() as unknown as ChildProcess;
    };
    await expect(
      runInSandbox(WORKTREE, "x", 60_000, { spawn, containerName: NAME }),
    ).rejects.toThrow("spawn exploded");
    expect(calls[1]).toEqual(["rm", "-f", NAME]);
  });

  it("survives a cleanup command that cannot be started", async () => {
    const main = new FakeChild();
    const calls: string[][] = [];
    const spawn: SpawnFn = (_command, args) => {
      calls.push(args);
      if (calls.length === 1) {
        return main as unknown as ChildProcess;
      }
      throw new Error("no docker for cleanup");
    };
    const pending = runInSandbox(WORKTREE, "x", 60_000, { spawn, containerName: NAME });
    main.finish(0);
    expect((await pending).exitCode).toBe(0);
    expect(calls[1]).toEqual(["rm", "-f", NAME]);
  });

  it("survives a cleanup command that errors while running", async () => {
    const main = new FakeChild();
    const calls: string[][] = [];
    const spawn: SpawnFn = (_command, args) => {
      calls.push(args);
      if (calls.length === 1) {
        return main as unknown as ChildProcess;
      }
      const helper = new FakeChild();
      process.nextTick(() => helper.emit("error", new Error("rm failed")));
      return helper as unknown as ChildProcess;
    };
    const pending = runInSandbox(WORKTREE, "x", 60_000, { spawn, containerName: NAME });
    main.finish(0);
    expect((await pending).exitCode).toBe(0);
  });

  it("gives each run a unique container name by default", async () => {
    const names: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const main = new FakeChild();
      const { spawn, calls } = harness(main);
      const pending = runInSandbox(WORKTREE, "x", 60_000, { spawn });
      main.finish(0);
      await pending;
      names.push(calls[0]?.[3] ?? "");
    }
    expect(names[0]).toMatch(/^night-watch-[0-9a-f]{12}$/);
    expect(names[0]).not.toBe(names[1]);
  });
});
