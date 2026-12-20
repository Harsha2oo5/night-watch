import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_COMMANDS } from "../src/core/config.js";
import type { SandboxResult } from "../src/tools/sandbox.js";

// Replaces the Docker runner, so the tester runs without Docker.
const sandboxMock = vi.hoisted(() => ({ runInSandbox: vi.fn() }));
vi.mock("../src/tools/sandbox.js", () => sandboxMock);

const {
  OUTPUT_TAIL_LINES,
  STEP_TIMEOUT_MS,
  createTesterTool,
  defaultWorktreePath,
  runTests,
  runTestsTool,
  tailOf,
} = await import("../src/tools/tester.js");

const WORKTREE = "C:\\work\\lodash-4.17.21";
const commands = { install: "npm ci", build: "npm run build", test: "npm test" };
const settings = { commands, retryFlakyOnce: true };

function run(overrides: Partial<SandboxResult> = {}): SandboxResult {
  return { exitCode: 0, durationMs: 10, timedOut: false, stdoutTail: "", stderrTail: "", ...overrides };
}

/** Answers the sandbox calls in order, and fails the test when there are more calls than answers. */
function answer(...runs: SandboxResult[]): void {
  for (const next of runs) {
    sandboxMock.runInSandbox.mockResolvedValueOnce(next);
  }
}

function commandsRun(): string[] {
  return sandboxMock.runInSandbox.mock.calls.map((call) => call[1] as string);
}

beforeEach(() => {
  sandboxMock.runInSandbox.mockReset();
});

describe("runTests", () => {
  it("passes when install, build and test all succeed, running them in order", async () => {
    answer(run({ durationMs: 100 }), run({ durationMs: 200 }), run({ durationMs: 300, stdoutTail: "12 passed" }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toEqual({ result: "pass", failedStep: null, durationMs: 600, outputTail: "12 passed" });
    expect(commandsRun()).toEqual(["npm ci", "npm run build", "npm test"]);
    expect(sandboxMock.runInSandbox.mock.calls.map((call) => [call[0], call[2]])).toEqual([
      [WORKTREE, STEP_TIMEOUT_MS.install],
      [WORKTREE, STEP_TIMEOUT_MS.build],
      [WORKTREE, STEP_TIMEOUT_MS.test],
    ]);
  });

  it("fails on both test runs and reports the second run's output", async () => {
    answer(run(), run(), run({ exitCode: 1, durationMs: 30, stdoutTail: "first" }), run({ exitCode: 1, durationMs: 40, stderrTail: "second" }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toEqual({ result: "fail", failedStep: "test", durationMs: 90, outputTail: "second" });
    expect(commandsRun()).toEqual(["npm ci", "npm run build", "npm test", "npm test"]);
  });

  it("flags a test that fails once and then passes as flaky, keeping the failure output", async () => {
    answer(run(), run(), run({ exitCode: 1, stdoutTail: "AssertionError: timing" }), run({ stdoutTail: "all passed" }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toEqual({
      result: "flaky",
      failedStep: "test",
      durationMs: 40,
      outputTail: "AssertionError: timing",
    });
  });

  it("does not re-run a failing test step when retryFlakyOnce is off", async () => {
    answer(run(), run(), run({ exitCode: 2, stdoutTail: "boom" }));
    const result = await runTests({ worktreePath: WORKTREE, settings: { commands, retryFlakyOnce: false } });
    expect(result).toMatchObject({ result: "fail", failedStep: "test", outputTail: "boom" });
    expect(commandsRun()).toHaveLength(3);
  });

  it("stops at a failing install without running build or test, and never retries it", async () => {
    answer(run({ exitCode: 1, durationMs: 50, stderrTail: "npm ERR! ERESOLVE" }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toEqual({ result: "fail", failedStep: "install", durationMs: 50, outputTail: "npm ERR! ERESOLVE" });
    expect(commandsRun()).toEqual(["npm ci"]);
  });

  it("stops at a failing build", async () => {
    answer(run(), run({ exitCode: 1, stdoutTail: "TS2307" }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toMatchObject({ result: "fail", failedStep: "build", outputTail: "TS2307" });
    expect(commandsRun()).toEqual(["npm ci", "npm run build"]);
  });

  it("fails when the test step times out on both runs, noting the timeout", async () => {
    answer(
      run(),
      run(),
      run({ exitCode: -1, timedOut: true, durationMs: 1000, stdoutTail: "first" }),
      run({ exitCode: -1, timedOut: true, durationMs: 2000, stdoutTail: "still running" }),
    );
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toEqual({
      result: "fail",
      failedStep: "test",
      durationMs: 3020,
      outputTail: "test step timed out\nstill running",
    });
    expect(commandsRun()).toHaveLength(4);
  });

  it("flags a test timeout followed by a passing re-run as flaky", async () => {
    answer(run(), run(), run({ exitCode: -1, timedOut: true, stdoutTail: "hung" }), run({ stdoutTail: "all passed" }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toEqual({
      result: "flaky",
      failedStep: "test",
      durationMs: 40,
      outputTail: "test step timed out\nhung",
    });
  });

  it("fails when a test timeout is followed by a failing re-run, without a timeout note", async () => {
    answer(run(), run(), run({ exitCode: -1, timedOut: true }), run({ exitCode: 1, stdoutTail: "27 failed" }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toMatchObject({ result: "fail", failedStep: "test", outputTail: "27 failed" });
  });

  it("fails on one test timeout when retryFlakyOnce is off", async () => {
    answer(run(), run(), run({ exitCode: -1, timedOut: true, stdoutTail: "still running" }));
    const result = await runTests({ worktreePath: WORKTREE, settings: { commands, retryFlakyOnce: false } });
    expect(result).toMatchObject({
      result: "fail",
      failedStep: "test",
      outputTail: "test step timed out\nstill running",
    });
    expect(commandsRun()).toHaveLength(3);
  });

  it("reports a test step whose container never started as an error, without a re-run", async () => {
    answer(run(), run(), run({ exitCode: -1, stderrTail: "failed to start docker" }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toMatchObject({ result: "error", failedStep: "test" });
    expect(result.outputTail).toBe("failed to start docker");
    expect(commandsRun()).toHaveLength(3);
  });

  it("reports a re-run that never started as an error", async () => {
    answer(run(), run(), run({ exitCode: 1 }), run({ exitCode: -1, stderrTail: "failed to start docker" }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toMatchObject({ result: "error", failedStep: "test", outputTail: "failed to start docker" });
  });

  it.each(["install", "build"] as const)("reports a %s timeout as an error and stops", async (step) => {
    answer(...(step === "build" ? [run()] : []), run({ exitCode: -1, timedOut: true, stdoutTail: "stuck" }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toMatchObject({ result: "error", failedStep: step, outputTail: `${step} step timed out\nstuck` });
    expect(commandsRun()).toHaveLength(step === "build" ? 2 : 1);
  });

  it("gives the configured timeout to the test step only, on the run and the re-run", async () => {
    answer(run(), run(), run({ exitCode: 1 }), run());
    await runTests({ worktreePath: WORKTREE, settings: { ...settings, testTimeoutMinutes: 1.5 } });
    expect(sandboxMock.runInSandbox.mock.calls.map((call) => call[2])).toEqual([
      STEP_TIMEOUT_MS.install,
      STEP_TIMEOUT_MS.build,
      90_000,
      90_000,
    ]);
  });

  it("reports a docker that could not start as an error", async () => {
    answer(run({ exitCode: -1, stderrTail: "failed to start docker: spawn docker ENOENT" }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result).toMatchObject({ result: "error", failedStep: "install" });
    expect(result.outputTail).toContain("failed to start docker");
    expect(commandsRun()).toHaveLength(1);
  });

  it("runs the default commands through the real sandbox function when none is injected", async () => {
    answer(run(), run(), run());
    const result = await runTests({ worktreePath: WORKTREE, settings: { commands: DEFAULT_COMMANDS, retryFlakyOnce: true } });
    expect(result.result).toBe("pass");
    expect(commandsRun()).toEqual([DEFAULT_COMMANDS.install, DEFAULT_COMMANDS.build, DEFAULT_COMMANDS.test]);
  });

  it("uses an injected sandbox instead of the default one", async () => {
    const sandbox = vi.fn(async () => run({ stdoutTail: "ok" }));
    const result = await runTests({ worktreePath: WORKTREE, settings, sandbox });
    expect(result.result).toBe("pass");
    expect(sandbox).toHaveBeenCalledTimes(3);
    expect(sandboxMock.runInSandbox).not.toHaveBeenCalled();
  });
});

describe("output tail", () => {
  it("keeps at most 60 lines, the last ones", () => {
    const lines = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`);
    const tail = tailOf(run({ stdoutTail: lines.join("\n") })).split("\n");
    expect(tail).toHaveLength(OUTPUT_TAIL_LINES);
    expect(tail[0]).toBe("line 41");
    expect(tail.at(-1)).toBe("line 100");
  });

  it("joins stdout and stderr and counts both against the limit", () => {
    const stdout = Array.from({ length: 50 }, (_, index) => `out ${index}`).join("\n");
    const stderr = Array.from({ length: 50 }, (_, index) => `err ${index}`).join("\n");
    const tail = tailOf(run({ stdoutTail: stdout, stderrTail: stderr })).split("\n");
    expect(tail).toHaveLength(OUTPUT_TAIL_LINES);
    expect(tail.at(-1)).toBe("err 49");
    expect(tail[0]).toBe("out 40");
  });

  it("redacts secrets even when the sandbox did not", () => {
    const tail = tailOf(run({ stderrTail: "GROQ_API_KEY=gsk_abcdefghijklmnopqrstuvwx\nBearer abcdefgh12345678" }));
    expect(tail).not.toContain("gsk_abcdefghijklmnopqrstuvwx");
    expect(tail).not.toContain("abcdefgh12345678");
    expect(tail).toContain("[REDACTED]");
  });

  it("is empty when the command printed nothing", () => {
    expect(tailOf(run())).toBe("");
  });

  it("is limited and redacted in a failing result", async () => {
    const noisy = Array.from({ length: 80 }, (_, index) => `n${index}`).join("\n");
    answer(run(), run(), run({ exitCode: 1, stdoutTail: `token=sk-abcdefghijklmnopqrstu\n${noisy}` }), run({ exitCode: 1, stdoutTail: `token=sk-abcdefghijklmnopqrstu\n${noisy}` }));
    const result = await runTests({ worktreePath: WORKTREE, settings });
    expect(result.outputTail.split("\n")).toHaveLength(OUTPUT_TAIL_LINES);
    expect(result.outputTail).not.toContain("sk-abcdefghijklmnopqrstu");
  });
});

describe("run_tests tool", () => {
  it("is registered with a strict input schema", () => {
    expect(runTestsTool.name).toBe("run_tests");
    const schema = runTestsTool.inputSchema as {
      type: string;
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, { type: string }>;
    };
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["jobId"]);
    expect(Object.keys(schema.properties).sort((a, b) => a.localeCompare(b))).toEqual(["jobId", "worktreePath"]);
  });

  it("is annotated medium risk and not destructive", () => {
    expect(runTestsTool.annotations).toMatchObject({ risk: "medium", destructive: false, readOnly: false });
  });

  it("runs the configured commands and returns the result", async () => {
    answer(run(), run(), run({ stdoutTail: "ok" }));
    const tool = createTesterTool({ loadSettings: () => settings });
    const result = await tool.execute({ jobId: "lodash@4.17.21", worktreePath: WORKTREE }, {} as never);
    expect(result).toMatchObject({ result: "pass", failedStep: null, outputTail: "ok" });
    expect(commandsRun()).toEqual(["npm ci", "npm run build", "npm test"]);
  });

  it("runs in the worktree prepare_worktree makes when no path is given", async () => {
    answer(run(), run(), run());
    const tool = createTesterTool({ loadSettings: () => settings });
    await tool.execute({ jobId: "@types/node@22.1.0" }, {} as never);
    const expected = path.resolve("work", "types-node-22.1.0");
    expect(defaultWorktreePath("@types/node@22.1.0")).toBe(expected);
    expect(sandboxMock.runInSandbox.mock.calls.map((call) => call[0])).toEqual([expected, expected, expected]);
  });

  it("returns an error result for a job id that is not <package>@<version>", async () => {
    const tool = createTesterTool({ loadSettings: () => settings });
    const result = await tool.execute({ jobId: "lodash" }, {} as never);
    expect(result).toMatchObject({ result: "error", failedStep: null });
    expect((result as { outputTail: string }).outputTail).toContain("Invalid job id");
    expect(sandboxMock.runInSandbox).not.toHaveBeenCalled();
  });

  it("reads the commands from night-watch.config.json by default", async () => {
    answer(run(), run(), run());
    const result = await runTestsTool.execute({ jobId: "lodash@4.17.21", worktreePath: WORKTREE }, {} as never);
    expect(result).toMatchObject({ result: "pass" });
    expect(commandsRun()).toHaveLength(3);
  });

  it("returns an error result instead of throwing when the sandbox call throws", async () => {
    const tool = createTesterTool({
      loadSettings: () => settings,
      sandbox: async () => {
        throw new Error("docker exploded GROQ_API_KEY=gsk_abcdefghijklmnopqrstuvwx");
      },
    });
    const result = await tool.execute({ jobId: "lodash@4.17.21", worktreePath: WORKTREE }, {} as never);
    expect(result).toMatchObject({ result: "error", failedStep: null, durationMs: 0 });
    expect((result as { outputTail: string }).outputTail).toContain("tester failed: docker exploded");
    expect((result as { outputTail: string }).outputTail).not.toContain("gsk_abcdefghijklmnopqrstuvwx");
  });

  it("returns an error result for an unreadable config, and for a thrown non-Error", async () => {
    const badConfig = createTesterTool({
      loadSettings: () => {
        throw new Error("Invalid config");
      },
    });
    expect(await badConfig.execute({ jobId: "a@1.0.0", worktreePath: WORKTREE }, {} as never)).toMatchObject({
      result: "error",
      outputTail: "tester failed: Invalid config",
    });

    const nonError = createTesterTool({
      loadSettings: () => settings,
      sandbox: () => Promise.reject("plain string"),
    });
    expect(await nonError.execute({ jobId: "a@1.0.0", worktreePath: WORKTREE }, {} as never)).toMatchObject({
      result: "error",
      outputTail: "tester failed: plain string",
    });
  });
});
