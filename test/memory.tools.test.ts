import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolDefinition } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  factFromToolResult,
  openTeamMemory,
  parsePeer,
  recordToolOutcome,
  type NewFact,
  type TeamMemory,
} from "../src/core/memory.js";
import type { LogEvent } from "../src/core/log.js";
import type { SandboxResult } from "../src/tools/sandbox.js";
import { createTesterTool } from "../src/tools/tester.js";
import { createUpgradeTool } from "../src/tools/upgrade.js";
import { withMemory } from "../src/workflow/run.js";

const ERESOLVE = [
  "npm error code ERESOLVE",
  "npm error While resolving: app@1.0.0",
  "npm error Found: react@17.0.2",
  "npm error Could not resolve dependency:",
  'npm error peer react@"^18.0.0" from react-dom@18.2.0',
].join("\n");

type Execute = (input: unknown, ...rest: unknown[]) => Promise<unknown>;

let dir: string;
let memory: TeamMemory;
let logged: LogEvent[];
const logger = {
  log: (event: LogEvent): void => {
    logged.push(event);
  },
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "night-watch-memtools-"));
  memory = openTeamMemory({ file: path.join(dir, "state", "memory.json") });
  logged = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(definition: ToolDefinition, input: unknown): Promise<unknown> {
  return (definition.execute as unknown as Execute)(input, {});
}

function sandboxResult(overrides: Partial<SandboxResult>): SandboxResult {
  return { exitCode: 0, durationMs: 5, timedOut: false, stdoutTail: "", stderrTail: "", ...overrides };
}

describe("parsePeer", () => {
  it("names the peer of an ERESOLVE report", () => {
    expect(parsePeer(ERESOLVE)).toBe("react");
    expect(parsePeer('npm ERR! peer @types/react@"^18" from react-dom@18.2.0')).toBe("@types/react");
  });

  it("returns undefined when no line names a peer", () => {
    expect(parsePeer("npm error code ERESOLVE")).toBeUndefined();
    expect(parsePeer("")).toBeUndefined();
  });

  it("stays fast on long input", () => {
    const started = Date.now();
    expect(parsePeer(`peer ${"a".repeat(200_000)}`)).toBeUndefined();
    expect(parsePeer("peer ".repeat(50_000))).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("factFromToolResult", () => {
  const flaky = { result: "flaky", failedStep: "test", durationMs: 1, outputTail: "1 failed" };

  it("turns a flaky test result into a flaky fact", () => {
    expect(factFromToolResult({ tool: "run_tests", pkg: "express", repo: "shop", result: flaky })).toEqual<NewFact>({
      package: "express",
      kind: "flaky",
      text: "express: tests are flaky in shop",
    });
  });

  it("reads a result wrapped as { content } or as JSON text", () => {
    const outcome = { tool: "run_tests", pkg: "express", repo: "shop" };
    expect(factFromToolResult({ ...outcome, result: { content: flaky } })?.kind).toBe("flaky");
    expect(factFromToolResult({ ...outcome, result: { content: JSON.stringify(flaky) } })?.kind).toBe("flaky");
    expect(factFromToolResult({ ...outcome, result: JSON.stringify(flaky) })?.kind).toBe("flaky");
  });

  it("teaches nothing from a pass, a fail, an error or an unreadable result", () => {
    const outcome = { tool: "run_tests", pkg: "express", repo: "shop" };
    for (const result of ["pass", "fail", "error"]) {
      expect(factFromToolResult({ ...outcome, result: { ...flaky, result } })).toBeUndefined();
    }
    expect(factFromToolResult({ ...outcome, result: "not json" })).toBeUndefined();
    expect(factFromToolResult({ ...outcome, result: undefined })).toBeUndefined();
  });

  it("turns an ERESOLVE skip into a peer fact with the peer named", () => {
    const result = { skipped: true, reason: `peer dependency conflict (ERESOLVE): ${ERESOLVE}` };
    expect(factFromToolResult({ tool: "apply_upgrade", pkg: "react-dom", repo: "shop", result })).toEqual<NewFact>({
      package: "react-dom",
      kind: "peer",
      text: "react-dom needs a peer upgrade of react",
    });
  });

  it("still records a peer fact when npm names no peer", () => {
    const result = { skipped: true, reason: "peer dependency conflict (ERESOLVE): nothing useful" };
    expect(factFromToolResult({ tool: "apply_upgrade", pkg: "react-dom", repo: "shop", result })?.text).toContain("did not name the peer");
  });

  it("teaches nothing from other upgrade results or other tools", () => {
    const outcome = { pkg: "express", repo: "shop" };
    expect(factFromToolResult({ ...outcome, tool: "apply_upgrade", result: { ok: true, commit: "c", message: "m" } })).toBeUndefined();
    expect(factFromToolResult({ ...outcome, tool: "apply_upgrade", result: { alreadyApplied: true } })).toBeUndefined();
    expect(factFromToolResult({ ...outcome, tool: "apply_upgrade", result: { skipped: true, reason: "other" } })).toBeUndefined();
    expect(factFromToolResult({ ...outcome, tool: "apply_upgrade", result: { ok: false, reason: "ERESOLVE" } })).toBeUndefined();
    expect(factFromToolResult({ ...outcome, tool: "fetch_changelog", result: flaky })).toBeUndefined();
  });
});

describe("recordToolOutcome", () => {
  it("stores the fact", () => {
    const errors: string[] = [];
    const result = { result: "flaky" };
    recordToolOutcome(memory, { tool: "run_tests", pkg: "express", repo: "shop", result }, (m) => errors.push(m));

    expect(memory.recall("express").map((fact) => fact.text)).toEqual(["express: tests are flaky in shop"]);
    expect(errors).toEqual([]);
  });

  it("reports a failure to store and does not throw", () => {
    const errors: string[] = [];
    const broken = {
      remember: (): never => {
        throw new Error("disk full");
      },
    };
    recordToolOutcome(broken, { tool: "run_tests", pkg: "express", repo: "shop", result: { result: "flaky" } }, (m) => errors.push(m));

    expect(errors).toEqual(["could not remember a fact about express: disk full"]);
  });

  it("reports an error that is not an Error", () => {
    const errors: string[] = [];
    const broken = {
      remember: (): never => {
        throw "plain text";
      },
    };
    recordToolOutcome(broken, { tool: "run_tests", pkg: "express", repo: "shop", result: { result: "flaky" } }, (m) => errors.push(m));

    expect(errors[0]).toContain("plain text");
  });
});

describe("withMemory", () => {
  function flakyTester(): ToolDefinition {
    let testRuns = 0;
    return createTesterTool({
      resetWorktree: () => Promise.resolve(),
      loadSettings: () => ({ commands: { install: "i", build: "b", test: "t" }, retryFlakyOnce: true }),
      sandbox: (_cwd, command) => {
        testRuns += command === "t" ? 1 : 0;
        return Promise.resolve(sandboxResult({ exitCode: command === "t" && testRuns === 1 ? 1 : 0 }));
      },
    }) as unknown as ToolDefinition;
  }

  function eresolveUpgrader(): ToolDefinition {
    const worktree = path.join(dir, "work");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(path.join(worktree, "package.json"), JSON.stringify({ dependencies: { "react-dom": "^17.0.0" } }));
    return createUpgradeTool({
      runSandbox: () => Promise.resolve(sandboxResult({ exitCode: 1, stderrTail: ERESOLVE })),
    }) as unknown as ToolDefinition;
  }

  it("records a flaky fact when run_tests comes back flaky, and returns the result unchanged", async () => {
    const [wrapped] = withMemory([flakyTester()], { memory, repo: "shop", logger });
    const result = await run(wrapped as ToolDefinition, { jobId: "express@4.21.2", worktreePath: dir });

    expect(result).toMatchObject({ result: "flaky", failedStep: "test" });
    expect(memory.recall("express").map((fact) => fact.text)).toEqual(["express: tests are flaky in shop"]);
  });

  it("records a peer fact when apply_upgrade skips on ERESOLVE", async () => {
    const [wrapped] = withMemory([eresolveUpgrader()], { memory, repo: "shop", logger });
    const result = await run(wrapped as ToolDefinition, { jobId: "react-dom@18.2.0", worktreePath: path.join(dir, "work") });

    expect(result).toMatchObject({ skipped: true });
    expect(memory.recall("react-dom").map((fact) => fact.text)).toEqual(["react-dom needs a peer upgrade of react"]);
  });

  it("leaves other tools alone", () => {
    const other = { name: "fetch_changelog", execute: () => Promise.resolve({}) } as unknown as ToolDefinition;
    expect(withMemory([other], { memory, repo: "shop", logger })).toEqual([other]);
  });

  it("warns, and still returns the result, when the job id cannot be read", async () => {
    const [wrapped] = withMemory([flakyTester()], { memory, repo: "shop", logger });
    const result = await run(wrapped as ToolDefinition, { jobId: "not a job id", worktreePath: dir });

    expect(result).toBeDefined();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ agent: "memory", outcome: "WARNING" });
  });

  it("warns, and still returns the result, when storing fails", async () => {
    const broken = {
      remember: (): never => {
        throw new Error("disk full");
      },
      recall: () => [],
    };
    const [wrapped] = withMemory([flakyTester()], { memory: broken, repo: "shop", logger });
    const result = await run(wrapped as ToolDefinition, { jobId: "express@4.21.2", worktreePath: dir });

    expect(result).toMatchObject({ result: "flaky" });
    expect(logged[0]?.message).toContain("disk full");
  });
});
