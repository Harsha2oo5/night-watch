import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileWorkflowRunStore,
  type AgentWorkflow,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type WorkflowStepHooks,
} from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadLedger } from "../src/core/ledger.js";
import type { LogEvent } from "../src/core/log.js";
import {
  WORKFLOW_ID,
  WORKFLOW_TOOLS,
  contentOf,
  createReviewerHook,
  decideJob,
  decisionContent,
  findUnfinishedRun,
  loadWorkflow,
  logEventFor,
  readReviewInput,
  recordFinishedJob,
  scannedJobIds,
  registerTools,
  type JobFacts,
} from "../src/workflow/run.js";

const SHA = "a1b2c3d4e5f6";

let dir: string;
const savedStoreKey = process.env.OMEGA_STORE_KEY;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "night-watch-run-"));
  // The run store encrypts its file: a throwaway key keeps the test off the key file in the user's Omega home.
  process.env.OMEGA_STORE_KEY = randomBytes(32).toString("base64");
});

afterEach(() => {
  if (savedStoreKey === undefined) {
    delete process.env.OMEGA_STORE_KEY;
  } else {
    process.env.OMEGA_STORE_KEY = savedStoreKey;
  }
  rmSync(dir, { recursive: true, force: true });
});

const job = { jobId: "express@5.1.0", pkg: "express", fromVersion: "4.19.0", toVersion: "5.1.0", jump: "major", security: null };
const passing = { result: "pass", failedStep: null, durationMs: 10, outputTail: "" };
const failing = { result: "fail", failedStep: "test", durationMs: 10, outputTail: "1 failed" };

function reviewInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    job,
    upgrade: { content: JSON.stringify({ branch: "night-watch/express-5.1.0", changelogSummary: "", breakingFlags: [] }) },
    tests: { content: passing },
    ...overrides,
  };
}

function facts(overrides: Partial<JobFacts> = {}): JobFacts {
  const read = readReviewInput(reviewInput());
  if (read === undefined) {
    throw new Error("the fixture input must be readable");
  }
  return { ...read, ...overrides };
}

describe("contentOf", () => {
  it("takes the content of an output and parses JSON text", () => {
    expect(contentOf({ content: '{"verdict":"safe"}' })).toEqual({ verdict: "safe" });
    expect(contentOf({ content: { verdict: "safe" } })).toEqual({ verdict: "safe" });
    expect(contentOf('{"a":1}')).toEqual({ a: 1 });
  });

  it("returns text that is not JSON as it is", () => {
    expect(contentOf({ content: "plain words" })).toBe("plain words");
    expect(contentOf(undefined)).toBeUndefined();
  });
});

describe("readReviewInput", () => {
  it("reads the job, the branch, the changelog flags and the test result", () => {
    const read = readReviewInput(
      reviewInput({ upgrade: { branch: "night-watch/x", breakingFlags: ["BREAKING CHANGE", 7] }, tests: failing }),
    );
    expect(read?.job).toEqual({ ...job, security: null });
    expect(read?.branch).toBe("night-watch/x");
    expect(read?.changelogFlags).toEqual(["BREAKING CHANGE"]);
    expect(read?.tests.result).toBe("fail");
  });

  it("falls back to the standard branch name when the upgrader named none", () => {
    const read = readReviewInput(reviewInput({ upgrade: "no json here" }));
    expect(read?.branch).toMatch(/express/);
    expect(read?.changelogFlags).toEqual([]);
  });

  it("reads security info and drops invalid advisory ids", () => {
    const security = { severity: "high", advisoryIds: ["GHSA-1", 2] };
    expect(readReviewInput(reviewInput({ job: { ...job, security } }))?.job.security).toEqual({
      severity: "high",
      advisoryIds: ["GHSA-1"],
    });
  });

  it.each([
    ["no input", undefined],
    ["a job without an id", reviewInput({ job: { ...job, jobId: "" } })],
    ["an unknown jump", reviewInput({ job: { ...job, jump: "huge" } })],
    ["an unknown test result", reviewInput({ tests: { result: "maybe" } })],
    ["no tests", reviewInput({ tests: undefined })],
  ])("returns undefined for %s", (_name, input) => {
    expect(readReviewInput(input)).toBeUndefined();
  });
});

describe("decideJob", () => {
  it("raises a model verdict that is less strict than the rules", () => {
    const decision = decideJob(facts({ tests: { result: "fail", outputTail: "1 failed" } }), { verdict: "safe", reason: "looks fine" });
    expect(decision).toMatchObject({ verdict: "broken", source: "rules", finished: true });
    expect(decision.flags).toContain("tests-failed");
    expect(decision.note).toMatch(/raised to broken/);
    expect(decision.reason).toBe("tests failed on both runs");
  });

  it("keeps a model verdict that is as strict as the rules, with the model's reason", () => {
    const decision = decideJob(facts(), { verdict: "review", reason: "  major jump, check the migration  " });
    expect(decision).toMatchObject({
      verdict: "review",
      source: "model",
      reason: "major jump, check the migration",
      note: undefined,
      finished: true,
    });
  });

  it("keeps a model verdict that is stricter than the rules", () => {
    const patch = facts({ job: { ...job, jump: "patch", security: null } as JobFacts["job"] });
    expect(decideJob(patch, { verdict: "broken", reason: "removes an export" })).toMatchObject({ verdict: "broken", source: "model" });
  });

  it("falls back to the rule verdict when the model gave none", () => {
    const decision = decideJob(facts(), "not json at all");
    expect(decision).toMatchObject({ verdict: "review", source: "rules", finished: true });
    expect(decision.note).toMatch(/missing or invalid/);
  });

  it("lists a passing security fix first", () => {
    const security: JobFacts["job"]["security"] = { severity: "high", advisoryIds: [] };
    const patch = facts({ job: { ...job, jump: "patch", security } as JobFacts["job"] });
    expect(decideJob(patch, { verdict: "safe", reason: "ok" })).toMatchObject({ verdict: "safe", listFirst: true });
  });

  it("does not finish a job whose tests could not run", () => {
    const decision = decideJob(facts({ tests: { result: "error", outputTail: "\n docker is not running\nmore" } }), { verdict: "safe" });
    expect(decision).toMatchObject({ verdict: "review", finished: false });
    expect(decision.reason).toBe("the tests gave no result: docker is not running");
  });

  it("does not finish a job whose facts are unreadable", () => {
    expect(decideJob(undefined, { verdict: "safe" })).toMatchObject({ verdict: "review", finished: false });
  });

  it("does not finish a job whose model call was left unfinished, whatever the model said", () => {
    const decision = decideJob(facts(), { verdict: "safe", reason: "ok" }, "every model is rate-limited");
    expect(decision).toMatchObject({ verdict: "review", finished: false });
    expect(decision.reason).toContain("every model is rate-limited");
  });

  it("carries the reviewer's risk, in lower case, and none when the reviewer gave none", () => {
    expect(decideJob(facts(), { verdict: "review", reason: "major", risk: " HIGH " }).risk).toBe("high");
    expect(decideJob(facts(), { verdict: "review", reason: "major" }).risk).toBeUndefined();
    expect(decideJob(facts(), { verdict: "review", reason: "major", risk: 3 }).risk).toBeUndefined();
  });
});

describe("recordFinishedJob", () => {
  it("writes a finished job to the ledger and is idempotent", () => {
    const ledger = loadLedger({ file: path.join(dir, "ledger.json") });
    const input = facts();
    const decision = decideJob(input, { verdict: "review", reason: "major", risk: "med" });
    const entry = recordFinishedJob(ledger, SHA, input, decision);
    expect(entry).toMatchObject({
      jobId: "express@5.1.0",
      baseSha: SHA,
      verdict: "review",
      reason: "major",
      branch: "night-watch/express-5.1.0",
      fromVersion: "4.19.0",
      risk: "med",
    });
    recordFinishedJob(ledger, SHA, input, decision);
    expect(ledger.list()).toHaveLength(1);
    expect(ledger.has("express@5.1.0", SHA)).toBe(true);
  });

  it("leaves a job that is not finished out of the ledger", () => {
    const ledger = loadLedger({ file: path.join(dir, "ledger.json") });
    const input = facts({ tests: { result: "error", outputTail: "" } });
    expect(recordFinishedJob(ledger, SHA, input, decideJob(input, { verdict: "safe" }))).toBeUndefined();
    expect(ledger.list()).toEqual([]);
  });
});

describe("scannedJobIds", () => {
  it("lists the job ids of a scan result, as an object or as JSON text", () => {
    const scan = { ok: true, baseSha: SHA, jobs: [{ jobId: "lodash@4.17.21" }, { jobId: "express@5.1.0" }, { nope: 1 }, "x"] };
    expect(scannedJobIds(scan)).toEqual(["lodash@4.17.21", "express@5.1.0"]);
    expect(scannedJobIds(JSON.stringify(scan))).toEqual(["lodash@4.17.21", "express@5.1.0"]);
  });

  it("lists nothing for a result without jobs", () => {
    expect(scannedJobIds({ ok: false, error: "docker is not running" })).toEqual([]);
    expect(scannedJobIds("not json")).toEqual([]);
    expect(scannedJobIds(undefined)).toEqual([]);
  });
});

describe("createReviewerHook", () => {
  type HookContext = Parameters<NonNullable<WorkflowStepHooks["afterNode"]>>[0];
  type HookOutcome = Parameters<NonNullable<WorkflowStepHooks["afterNode"]>>[1];

  function setup(unfinishedReason?: (jobId: string) => string | undefined) {
    const events: LogEvent[] = [];
    const ledger = loadLedger({ file: path.join(dir, "ledger.json") });
    const hook = createReviewerHook({
      ledger,
      baseSha: () => Promise.resolve(SHA),
      logger: { log: (event) => void events.push(event) },
      unfinishedReason,
    });
    const context = (nodeId: string, nodeInput: unknown): HookContext =>
      ({ node: { id: nodeId }, nodeInput }) as unknown as HookContext;
    const outcome = (output: unknown): HookOutcome => ({ output, cached: false }) as HookOutcome;
    return { events, ledger, hook, context, outcome };
  }

  it("enforces the floor, replaces the content and records the job", async () => {
    const { events, ledger, hook, context, outcome } = setup();
    const replaced = await hook(
      context("reviewer", reviewInput({ tests: { content: failing } })),
      outcome({ content: JSON.stringify({ verdict: "safe", reason: "fine", risk: "low" }) }),
    );
    expect(replaced).toEqual({
      output: {
        content: {
          verdict: "broken",
          reason: "tests failed on both runs",
          source: "rules",
          flags: ["tests-failed"],
          listFirst: false,
          finished: true,
          note: "model verdict safe is less strict than the rules; raised to broken",
          risk: "low",
        },
      },
    });
    expect(ledger.get("express@5.1.0", SHA)?.verdict).toBe("broken");
    expect(ledger.get("express@5.1.0", SHA)?.risk).toBe("low");
    expect(events).toMatchObject([{ event: "STEP END", agent: "reviewer", job: "express@5.1.0", outcome: "BROKEN" }]);
  });

  it("does not record a job whose model call was left unfinished", async () => {
    const { events, ledger, hook, context, outcome } = setup((jobId) => (jobId === "express@5.1.0" ? "every model is rate-limited" : undefined));
    await hook(context("reviewer", reviewInput()), outcome({ content: JSON.stringify({ verdict: "safe", reason: "fine", risk: "low" }) }));
    expect(ledger.list()).toEqual([]);
    expect(events[0]).toMatchObject({ outcome: "UNFINISHED" });
    expect(events[0]?.message).toContain("rate-limited");
  });

  it("returns the bare answer when the output has no content wrapper", async () => {
    const { hook, context, outcome } = setup();
    const replaced = await hook(context("reviewer", reviewInput()), outcome({ verdict: "safe", reason: "ok" }));
    expect(replaced).toEqual({ output: decisionContent({ verdict: "safe" }, decideJob(facts(), { verdict: "safe", reason: "ok" })) });
  });

  it("does not record a job whose tests gave no result", async () => {
    const { events, ledger, hook, context, outcome } = setup();
    await hook(context("reviewer", reviewInput({ tests: { result: "error", outputTail: "timeout" } })), outcome({ content: "{}" }));
    expect(ledger.list()).toEqual([]);
    expect(events[0]?.outcome).toBe("UNFINISHED");
  });

  it("ignores every other step", async () => {
    const { events, ledger, hook, context, outcome } = setup();
    expect(await hook(context("tester", reviewInput()), outcome({ content: "{}" }))).toBeUndefined();
    expect(ledger.list()).toEqual([]);
    expect(events).toEqual([]);
  });
});

describe("logEventFor", () => {
  const base = { timestamp: "2026-12-20T23:00:00Z", workflowId: "night-watch", workflowRunId: "r1", traceId: "t1" } as const;
  const event = (fields: Partial<AgentWorkflowStreamEvent> & Pick<AgentWorkflowStreamEvent, "kind">): AgentWorkflowStreamEvent => ({
    ...base,
    ...fields,
  });

  it("logs a step start with the node path and kind", () => {
    expect(logEventFor(event({ kind: "workflow.step.started", nodeId: "tester", nodeKind: "tool", path: ["jobs"] }))).toEqual({
      event: "STEP START",
      agent: "tester",
      step: "jobs/tester",
      message: "tool",
    });
  });

  it("logs a step end with its duration", () => {
    const step = { startedAt: "2026-12-20T23:00:00.000Z", endedAt: "2026-12-20T23:02:14.000Z" };
    const logged = logEventFor(event({ kind: "workflow.step.finished", nodeId: "tester", step: step as AgentWorkflowStreamEvent["step"] }));
    expect(logged).toMatchObject({ event: "STEP END", agent: "tester", outcome: "OK", durationMs: 134_000 });
  });

  it("cuts a provider's whole error body to a short message that keeps the status and the retry hint", () => {
    const body =
      '429 {"error":{"message":"Rate limit reached for model `openai/gpt-oss-120b` in organization `org_01abcdefghijklmnop` service tier `on_demand` ' +
      "on tokens per minute (TPM): Limit 8000, Used 7000, Requested 2000. Please try again in 23.9625s. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing\",\"type\":\"tokens\"}}";
    for (const kind of ["workflow.step.failed", "workflow.failed", "workflow.step.retrying"] as const) {
      const message = logEventFor(event({ kind, nodeId: "reporter", error: body }))?.message ?? "";
      expect(message.length).toBeLessThanOrEqual(200);
      expect(message).toMatch(/^429 /);
      expect(message).toContain("Please try again in 23.9625s");
      expect(message).not.toContain("org_01");
    }
  });

  it("logs a failed step as an error with its message", () => {
    expect(logEventFor(event({ kind: "workflow.step.failed", nodeId: "scout", error: "docker is not running" }))).toMatchObject({
      event: "ERROR",
      agent: "scout",
      outcome: "FAILED",
      message: "docker is not running",
    });
  });

  it("logs a handoff when a checkpoint has next nodes, and nothing when it has none", () => {
    expect(logEventFor(event({ kind: "workflow.checkpointed", currentNodeIds: ["scout"], nextNodeIds: ["any-jobs"] }))).toMatchObject({
      event: "HANDOFF",
      message: "scout -> any-jobs",
    });
    expect(logEventFor(event({ kind: "workflow.checkpointed", currentNodeIds: ["output"], nextNodeIds: [] }))).toBeUndefined();
  });

  it("logs a stopped workflow and leaves model stream chunks out", () => {
    expect(logEventFor(event({ kind: "workflow.waiting" }))).toMatchObject({ event: "STOPPED", outcome: "WAITING" });
    expect(logEventFor(event({ kind: "workflow.model.stream" }))).toBeUndefined();
  });
});

describe("findUnfinishedRun", () => {
  const workflow = (id: string): AgentWorkflow => ({ id, name: id, version: "1", entryNodeIds: [], nodes: [], edges: [] }) as unknown as AgentWorkflow;

  function output(id: string, status: AgentWorkflowRunOutput["status"], checkpoints: number): AgentWorkflowRunOutput {
    const list = Array.from({ length: checkpoints }, (_, index) => ({
      id: `${id}-cp${index}`,
      phase: "after_superstep",
      superstep: index,
      createdAt: "2026-12-20T23:00:00.000Z",
      completedNodeIds: [],
      scheduledNodeIds: [],
      matchedEdgeIds: [],
      nextNodeIds: [],
      state: {},
    }));
    return {
      id,
      workflowId: WORKFLOW_ID,
      traceId: `trace-${id}`,
      status,
      startedAt: "2026-12-20T23:00:00.000Z",
      endedAt: "2026-12-20T23:00:01.000Z",
      supersteps: checkpoints,
      output: null,
      steps: [],
      checkpoints: list,
    } as unknown as AgentWorkflowRunOutput;
  }

  async function saveRun(store: FileWorkflowRunStore, id: string, status: AgentWorkflowRunOutput["status"], checkpoints = 1, workflowId = WORKFLOW_ID): Promise<void> {
    await store.save({ workflow: workflow(workflowId), input: { input: { runId: id } }, run: output(id, status, checkpoints) });
  }

  it("returns undefined for a missing file and for a store without waiting runs", async () => {
    const store = new FileWorkflowRunStore(path.join(dir, "state", "workflow-runs.json"));
    expect(await findUnfinishedRun(store)).toBeUndefined();
    await saveRun(store, "done", "succeeded");
    await saveRun(store, "broke", "failed");
    expect(await findUnfinishedRun(store)).toBeUndefined();
  });

  it("finds a waiting run in a stored file, read again by a new store", async () => {
    const file = path.join(dir, "state", "workflow-runs.json");
    await saveRun(new FileWorkflowRunStore(file), "stopped", "waiting", 3);
    const found = await findUnfinishedRun(new FileWorkflowRunStore(file));
    expect(found?.id).toBe("stopped");
    expect(found?.run.checkpoints).toHaveLength(3);
  });

  it("picks the newest waiting run and skips ones with no checkpoint or of another workflow", async () => {
    const store = new FileWorkflowRunStore(path.join(dir, "workflow-runs.json"));
    await saveRun(store, "older", "waiting");
    await saveRun(store, "no-checkpoint", "waiting", 0);
    await saveRun(store, "other", "waiting", 1, "something-else");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await saveRun(store, "newer", "waiting");
    expect((await findUnfinishedRun(store))?.id).toBe("newer");
  });
});

describe("workflow wiring", () => {
  it("loads the night-watch workflow", () => {
    expect(loadWorkflow().id).toBe(WORKFLOW_ID);
  });

  it("registers the six tools the workflow and its agents call", () => {
    const names: string[] = [];
    registerTools({ register: (definition) => (names.push(definition.name), undefined as never) });
    expect(names.sort()).toEqual(
      ["apply_upgrade", "fetch_changelog", "prepare_worktree", "run_tests", "scan_dependencies", "write_report"],
    );
    expect(WORKFLOW_TOOLS).toHaveLength(6);
  });
});
