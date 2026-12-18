import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolDefinition, WorkflowStepHooks } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  RECALL_LIMIT,
  memoryLines,
  openTeamMemory,
  withMemories,
  type MemoryFact,
  type TeamMemory,
} from "../src/core/memory.js";
import type { LogEvent } from "../src/core/log.js";
import type { SandboxResult } from "../src/tools/sandbox.js";
import { createTesterTool } from "../src/tools/tester.js";
import { createMemoryHook, readReviewInput, withMemory } from "../src/workflow/run.js";

type HookContext = Parameters<NonNullable<WorkflowStepHooks["afterNode"]>>[0];
type HookOutcome = Parameters<NonNullable<WorkflowStepHooks["afterNode"]>>[1];
type Execute = (input: unknown, ...rest: unknown[]) => Promise<unknown>;

const job = { jobId: "express@5.1.0", pkg: "express", fromVersion: "4.19.0", toVersion: "5.1.0", jump: "major", security: null };

let dir: string;
let tick: number;
let memory: TeamMemory;
let logged: LogEvent[];
const logger = {
  log: (event: LogEvent): void => {
    logged.push(event);
  },
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "night-watch-meminput-"));
  tick = 0;
  memory = openTeamMemory({
    file: path.join(dir, "state", "memory.json"),
    now: () => new Date(Date.UTC(2026, 11, 1, 0, (tick += 1))),
  });
  logged = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function nodeCtx(id: string): HookContext {
  return { node: { id } } as unknown as HookContext;
}

function outcomeOf(output: unknown): HookOutcome {
  return { output, cached: false } as unknown as HookOutcome;
}

function fact(text: string): MemoryFact {
  return { id: "mem_1", package: "express", kind: "flaky", text, at: "2026-12-01T00:01:00.000Z" };
}

describe("memoryLines and withMemories", () => {
  it("writes one line per memory with the day it was noted", () => {
    expect(memoryLines([fact("express: tests are flaky in shop")])).toEqual(["express: tests are flaky in shop (noted 2026-12-01)"]);
  });

  it("adds the memories to an object, or to the content of a wrapped one", () => {
    expect(withMemories({ a: 1 }, ["m"])).toEqual({ a: 1, memories: ["m"] });
    expect(withMemories({ content: { result: "pass" } }, ["m"])).toEqual({ content: { result: "pass", memories: ["m"] } });
    expect(withMemories({ content: JSON.stringify({ result: "pass" }) }, ["m"])).toEqual({ content: { result: "pass", memories: ["m"] } });
    expect(withMemories(JSON.stringify({ a: 1 }), ["m"])).toEqual({ a: 1, memories: ["m"] });
  });

  it("changes nothing without memories or without an object", () => {
    const output = { a: 1 };
    expect(withMemories(output, [])).toBe(output);
    expect(withMemories("plain words", ["m"])).toBe("plain words");
    expect(withMemories(undefined, ["m"])).toBeUndefined();
  });
});

describe("the upgrader's input", () => {
  it("gets at most five memories about the job's package, newest first", async () => {
    for (let n = 1; n <= RECALL_LIMIT + 1; n += 1) {
      memory.remember({ package: "express", kind: "flaky", text: `express fact ${n}` });
    }
    memory.remember({ package: "lodash", kind: "peer", text: "lodash fact" });

    const hook = createMemoryHook({ memory, logger });
    const replaced = await hook(nodeCtx("job"), outcomeOf(job));

    const memories = (replaced?.output as { memories: string[] }).memories;
    expect(memories).toHaveLength(RECALL_LIMIT);
    expect(memories[0]).toBe("express fact 6 (noted 2026-12-01)");
    expect(memories.join("\n")).not.toContain("lodash");
    expect(replaced?.output).toMatchObject(job);
    expect(memory.notes().used).toHaveLength(RECALL_LIMIT);
  });

  it("passes a job nobody remembers anything about unchanged", async () => {
    memory.remember({ package: "lodash", kind: "peer", text: "lodash fact" });
    expect(await createMemoryHook({ memory, logger })(nodeCtx("job"), outcomeOf(job))).toBeUndefined();
  });

  it("leaves other steps and unreadable jobs alone", async () => {
    memory.remember({ package: "express", kind: "flaky", text: "a fact" });
    const hook = createMemoryHook({ memory, logger });

    expect(await hook(nodeCtx("tester"), outcomeOf(job))).toBeUndefined();
    expect(await hook(nodeCtx("job"), outcomeOf({ pkg: "express" }))).toBeUndefined();
    expect(await hook(nodeCtx("job"), outcomeOf(undefined))).toBeUndefined();
  });

  it("logs a warning and goes on when memory cannot be read", async () => {
    const broken = {
      recall: (): never => {
        throw new Error("unreadable");
      },
    };
    const replaced = await createMemoryHook({ memory: broken, logger })(nodeCtx("job"), outcomeOf(job));

    expect(replaced).toBeUndefined();
    expect(logged[0]).toMatchObject({ agent: "memory", outcome: "WARNING" });
    expect(logged[0]?.message).toContain("unreadable");
  });
});

describe("the reviewer's input", () => {
  function tester(result: "pass" | "flaky"): ToolDefinition {
    let testRuns = 0;
    return createTesterTool({
      resetWorktree: () => Promise.resolve(),
      loadSettings: () => ({ commands: { install: "i", build: "b", test: "t" }, retryFlakyOnce: true }),
      sandbox: (_cwd, command): Promise<SandboxResult> => {
        testRuns += command === "t" ? 1 : 0;
        const failed = result === "flaky" && command === "t" && testRuns === 1;
        return Promise.resolve({ exitCode: failed ? 1 : 0, durationMs: 1, timedOut: false, stdoutTail: "", stderrTail: "" });
      },
    }) as unknown as ToolDefinition;
  }

  async function runTester(result: "pass" | "flaky", tools = [tester(result)]): Promise<unknown> {
    const [wrapped] = withMemory(tools, { memory, repo: "shop", logger });
    return (wrapped?.execute as unknown as Execute)({ jobId: "express@5.1.0", worktreePath: dir }, {});
  }

  it("carries the memories, the fresh flaky fact included, in the test result", async () => {
    memory.remember({ package: "express", kind: "peer", text: "express needs a peer upgrade of body-parser" });

    const result = (await runTester("flaky")) as { result: string; memories: string[] };

    expect(result.result).toBe("flaky");
    expect(result.memories).toEqual([
      "express: tests are flaky in shop (noted 2026-12-01)",
      "express needs a peer upgrade of body-parser (noted 2026-12-01)",
    ]);
  });

  it("adds nothing when the team remembers nothing about the package", async () => {
    expect(await runTester("pass")).not.toHaveProperty("memories");
  });

  it("still reads as the reviewer's job facts with memories in the test result", async () => {
    memory.remember({ package: "express", kind: "flaky", text: "a fact" });
    const tests = await runTester("pass");

    const facts = readReviewInput({ job, upgrade: { branch: "night-watch/x", breakingFlags: [] }, tests: { content: tests } });
    expect(facts?.tests.result).toBe("pass");
    expect(facts?.job.pkg).toBe("express");
  });

  it("warns and returns the plain result when recalling fails", async () => {
    const broken = {
      remember: () => fact("x"),
      recall: (): never => {
        throw new Error("unreadable");
      },
    };
    const [wrapped] = withMemory([tester("pass")], { memory: broken, repo: "shop", logger });
    const result = await (wrapped?.execute as unknown as Execute)({ jobId: "express@5.1.0", worktreePath: dir }, {});

    expect(result).toMatchObject({ result: "pass" });
    expect(result).not.toHaveProperty("memories");
    expect(logged[0]?.message).toContain("unreadable");
  });
});

describe("agent instructions", () => {
  for (const agent of ["upgrader", "reviewer"]) {
    it(`tells the ${agent} that memories are hints, not facts`, () => {
      const spec = JSON.parse(readFileSync(path.join("src", "agents", `${agent}.agent.json`), "utf8")) as { instructions: string };
      expect(spec.instructions).toMatch(/`memories`/);
      expect(spec.instructions).toMatch(/hints, not facts/);
    });
  }
});
