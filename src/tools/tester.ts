// Tester: runs a target's install, build and test commands in the sandbox, in order,
// and reduces them to one verdict-ready result. A failing test step is re-run once to
// tell a flaky test from a broken upgrade.
import { existsSync } from "node:fs";
import path from "node:path";
import { tool } from "@future-agi/omega-core";
import { loadConfig, type CommandsConfig } from "../core/config.js";
import { redact } from "../core/redact.js";
import { runInSandbox, type SandboxResult } from "./sandbox.js";
import { DEFAULT_WORK_DIR, cleanWorktree, jobSlug } from "./worktree.js";

export type TestStep = keyof CommandsConfig;

/** The order the steps run in; the first failure stops the run. */
export const TEST_STEPS: readonly TestStep[] = ["install", "build", "test"];

/** Most lines of output the result keeps. */
export const OUTPUT_TAIL_LINES = 60;

/** How long each step may run before its container is killed. */
export const STEP_TIMEOUT_MS: Readonly<Record<TestStep, number>> = {
  install: 900_000,
  build: 900_000,
  test: 1_800_000,
};

export type TestResultKind = "pass" | "fail" | "flaky" | "error";

export type TesterResult = {
  /**
   * `pass`: every step passed. `fail`: a step exited non-zero (a test step, on both runs when
   * it is re-run). `flaky`: the test step failed once, then passed. `error`: no verdict is
   * possible, because a step timed out or the sandbox could not start.
   */
  result: TestResultKind;
  /** The step that failed, errored or flaked; null for `pass`. */
  failedStep: TestStep | null;
  /** Total time of every command that ran. */
  durationMs: number;
  /** The last lines of the relevant step's output, redacted. */
  outputTail: string;
};

/** Runs one command in the sandbox; replaceable in tests. */
export type SandboxRunner = (
  worktreePath: string,
  command: string,
  timeoutMs: number,
) => Promise<SandboxResult>;

export interface TesterSettings {
  commands: CommandsConfig;
  retryFlakyOnce: boolean;
}

export interface RunTestsOptions {
  worktreePath: string;
  settings: TesterSettings;
  /** Replaceable in tests; defaults to the Docker sandbox. */
  sandbox?: SandboxRunner | undefined;
}

/** `exitCode` the sandbox reports when docker never ran the command (see EXIT_NOT_RUN). */
const NOT_RUN = -1;

function succeeded(run: SandboxResult): boolean {
  return run.exitCode === 0 && !run.timedOut;
}

/** A timeout or a command that never started says nothing about the upgrade. */
function inconclusive(run: SandboxResult): boolean {
  return run.timedOut || run.exitCode === NOT_RUN;
}

/** Keeps the last `OUTPUT_TAIL_LINES` lines of stdout then stderr, with secrets removed. */
export function tailOf(run: SandboxResult): string {
  const text = [run.stdoutTail, run.stderrTail].filter((part) => part !== "").join("\n");
  return redact(text.split(/\r?\n/).slice(-OUTPUT_TAIL_LINES).join("\n"));
}

function stopped(
  result: Exclude<TestResultKind, "pass">,
  step: TestStep,
  run: SandboxResult,
  durationMs: number,
): TesterResult {
  const note = run.timedOut ? `${step} step timed out\n` : "";
  return { result, failedStep: step, durationMs, outputTail: note + tailOf(run) };
}

/**
 * Re-runs the failing test step once. A pass is flaky: the first failure's output is kept,
 * because that is what a reviewer needs to see. Anything else stands as a failure.
 */
async function retryTestStep(
  sandbox: SandboxRunner,
  options: RunTestsOptions,
  first: SandboxResult,
  elapsed: number,
): Promise<TesterResult> {
  const second = await sandbox(
    options.worktreePath,
    options.settings.commands.test,
    STEP_TIMEOUT_MS.test,
  );
  const durationMs = elapsed + second.durationMs;
  if (succeeded(second)) {
    return stopped("flaky", "test", first, durationMs);
  }
  return stopped(inconclusive(second) ? "error" : "fail", "test", second, durationMs);
}

/**
 * Runs install, build and test in the sandbox, stopping at the first failure. Never
 * throws for a failing command: the outcome is in the result.
 */
export async function runTests(options: RunTestsOptions): Promise<TesterResult> {
  const sandbox = options.sandbox ?? runInSandbox;
  let elapsed = 0;
  let last: SandboxResult | undefined;

  for (const step of TEST_STEPS) {
    const run = await sandbox(options.worktreePath, options.settings.commands[step], STEP_TIMEOUT_MS[step]);
    elapsed += run.durationMs;
    last = run;
    if (succeeded(run)) {
      continue;
    }
    if (inconclusive(run)) {
      return stopped("error", step, run, elapsed);
    }
    if (step === "test" && options.settings.retryFlakyOnce) {
      return retryTestStep(sandbox, options, run, elapsed);
    }
    return stopped("fail", step, run, elapsed);
  }
  return {
    result: "pass",
    failedStep: null,
    durationMs: elapsed,
    outputTail: last === undefined ? "" : tailOf(last),
  };
}

type RunTestsInput = {
  jobId: string;
  worktreePath?: string;
};

/** Where prepare_worktree puts a job's worktree, so a workflow step can name the job alone. */
export function defaultWorktreePath(jobId: string): string {
  return path.resolve(DEFAULT_WORK_DIR, jobSlug(jobId));
}

export interface TesterToolDeps {
  /** Where the commands come from; defaults to night-watch.config.json. */
  loadSettings?: () => TesterSettings;
  sandbox?: SandboxRunner;
  /**
   * Cleans the worktree before the steps run, so a run resumed after a crash does not test
   * leftovers of the one that died. Defaults to `cleanWorktree`, skipped when the path is not a worktree.
   */
  resetWorktree?: (worktreePath: string) => Promise<void>;
}

async function resetExistingWorktree(worktreePath: string): Promise<void> {
  // A worktree has a `.git` file; without one there is nothing to reset.
  if (existsSync(path.join(worktreePath, ".git"))) {
    await cleanWorktree(worktreePath);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Builds the Omega tool; the dependencies are replaceable so tests need no Docker or config file. */
export function createTesterTool(deps: TesterToolDeps = {}) {
  const loadSettings = deps.loadSettings ?? (() => loadConfig());
  return tool<RunTestsInput, TesterResult>({
    name: "run_tests",
    description:
      "Tester: run the target's install, build and test commands (from the config) in the Docker " +
      "sandbox against one job's worktree, in order, stopping at the first failure. A failing test " +
      "step is re-run once when retryFlakyOnce is set; a pass on the re-run is reported as flaky. " +
      "Returns { result: pass|fail|flaky|error, failedStep, durationMs, outputTail }, with at most " +
      `${OUTPUT_TAIL_LINES} lines of redacted output. Never throws for a failing command.`,
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          minLength: 1,
          description: "The job id, `<pkg>@<toVersion>`.",
        },
        worktreePath: {
          type: "string",
          minLength: 1,
          description:
            "Absolute host path of the job's git worktree. Defaults to where prepare_worktree " +
            "puts it (work/<job slug>).",
        },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
    annotations: {
      title: "Run the target's install, build and tests for one job",
      risk: "medium",
      destructive: false,
      readOnly: false,
      idempotent: true,
      openWorld: true,
    },
    execute: async ({ jobId, worktreePath }) => {
      try {
        const target = worktreePath ?? defaultWorktreePath(jobId);
        await (deps.resetWorktree ?? resetExistingWorktree)(target);
        return await runTests({
          worktreePath: target,
          settings: loadSettings(),
          sandbox: deps.sandbox,
        });
      } catch (error) {
        return {
          result: "error",
          failedStep: null,
          durationMs: 0,
          outputTail: redact(`tester failed: ${messageOf(error)}`),
        };
      }
    },
  });
}

/** The tool the Tester node uses. */
export const runTestsTool = createTesterTool();
