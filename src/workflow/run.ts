// Workflow runner wiring: runs night-watch.workflow.json with Omega's AgentWorkflowRunner and
// keeps every superstep in a FileWorkflowRunStore, so a run that stops can be resumed.
// The pure pieces (reading the job facts, the verdict floor, the ledger entry, the run log
// line of an event, finding an unfinished run) are exported on their own and tested alone.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  workflowRunCheckpoint,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunInput,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type AgentWorkflowStreamEventKind,
  type JsonObject,
  type ModelProvider,
  type ToolDefinition,
  type ToolRegistry,
  type WorkflowRunRecord,
  type WorkflowRunStore,
  type WorkflowStepHooks,
} from "@future-agi/omega-core";
import { loadAgents } from "../agents/index.js";
import type { NightWatchConfig } from "../core/config.js";
import { shortError } from "../core/errorText.js";
import { loadLedger, type Ledger, type LedgerEntry } from "../core/ledger.js";
import { createRunLogger, type LogEvent, type RunLogger } from "../core/log.js";
import { memoryLines, recordToolOutcome, withMemories, type TeamMemory } from "../core/memory.js";
import type { ShiftTally } from "../core/tally.js";
import { createModelRuntime, type Env, type ModelRuntime, type ModelRuntimeOptions } from "../core/runtime.js";
import { fetchChangelogTool } from "../tools/changelog.js";
import { createReportTool, writeReportTool } from "../tools/report.js";
import { readBaseSha, scanDependenciesTool, SEVERITIES, type ScanJob, type SecurityInfo } from "../tools/scan.js";
import { runTestsTool, type TestResultKind } from "../tools/tester.js";
import { applyUpgradeTool } from "../tools/upgrade.js";
import { branchName, parseJobId, prepareWorktreeTool } from "../tools/worktree.js";
import {
  enforceVerdict,
  preVerdict,
  type FinalVerdict,
  type PreVerdict,
  type RuleId,
  type TestOutcome,
  type Verdict,
} from "../verdict.js";

export const WORKFLOW_ID = "night-watch";
export const WORKFLOW_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "night-watch.workflow.json");
export const DEFAULT_STORE_FILE = path.join("state", "workflow-runs.json");

const SCAN_TOOL = "scan_dependencies";
const REVIEWER_NODE = "reviewer";
const JUMPS: readonly unknown[] = ["patch", "minor", "major"];
const TEST_RESULTS: readonly unknown[] = ["pass", "fail", "flaky", "error"];

type Raw = Record<string, unknown>;

function isRecord(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(raw: Raw, key: string): string | undefined {
  const value = raw[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** A model or tool answer may arrive as JSON text. Anything that is not JSON text comes back as it is. */
function parseJsonText(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** The `content` of a step output (parsed when it is JSON text), or the output itself when it has none. */
export function contentOf(output: unknown): unknown {
  const parsed = parseJsonText(output);
  return isRecord(parsed) && "content" in parsed ? parseJsonText(parsed.content) : parsed;
}

// ---------------------------------------------------------------------------------------------
// Job facts: what the rules need, read from the input of the reviewer step.
// ---------------------------------------------------------------------------------------------

export interface TestsSummary {
  result: TestResultKind;
  outputTail: string;
  /** How long the tests took, in milliseconds, when the tester said. */
  durationMs?: number;
}

export interface JobFacts {
  job: ScanJob;
  tests: TestsSummary;
  /** Branch the upgrader made; the standard branch name of the job when it named none. */
  branch: string;
  changelogFlags: string[];
}

function readSecurity(value: unknown): SecurityInfo | null {
  if (!isRecord(value) || !(SEVERITIES as readonly unknown[]).includes(value.severity)) {
    return null;
  }
  const ids = Array.isArray(value.advisoryIds) ? value.advisoryIds.filter((id): id is string => typeof id === "string") : [];
  return { severity: value.severity as SecurityInfo["severity"], advisoryIds: ids };
}

function readJob(value: unknown): ScanJob | undefined {
  const raw = contentOf(value);
  if (!isRecord(raw)) {
    return undefined;
  }
  const jobId = text(raw, "jobId");
  const pkg = text(raw, "pkg");
  const fromVersion = text(raw, "fromVersion");
  const toVersion = text(raw, "toVersion");
  if (jobId === undefined || pkg === undefined || fromVersion === undefined || toVersion === undefined) {
    return undefined;
  }
  if (!JUMPS.includes(raw.jump)) {
    return undefined;
  }
  return { jobId, pkg, fromVersion, toVersion, jump: raw.jump as ScanJob["jump"], security: readSecurity(raw.security) };
}

function readTests(value: unknown): TestsSummary | undefined {
  const raw = contentOf(value);
  if (!isRecord(raw) || !TEST_RESULTS.includes(raw.result)) {
    return undefined;
  }
  const summary: TestsSummary = {
    result: raw.result as TestResultKind,
    outputTail: typeof raw.outputTail === "string" ? raw.outputTail : "",
  };
  if (typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0) {
    summary.durationMs = Math.round(raw.durationMs);
  }
  return summary;
}

function readUpgrade(value: unknown): { branch: string | undefined; flags: string[] } {
  const raw = contentOf(value);
  if (!isRecord(raw)) {
    return { branch: undefined, flags: [] };
  }
  const flags = Array.isArray(raw.breakingFlags) ? raw.breakingFlags.filter((flag): flag is string => typeof flag === "string") : [];
  return { branch: text(raw, "branch"), flags };
}

/** Reads `{ job, upgrade, tests }` (the input of the reviewer step). Undefined when the job or the tests are unreadable. */
export function readReviewInput(nodeInput: unknown): JobFacts | undefined {
  const input = parseJsonText(nodeInput);
  if (!isRecord(input)) {
    return undefined;
  }
  const job = readJob(input.job);
  const tests = readTests(input.tests);
  if (job === undefined || tests === undefined) {
    return undefined;
  }
  const upgrade = readUpgrade(input.upgrade);
  return { job, tests, branch: upgrade.branch ?? branchName(job.jobId), changelogFlags: upgrade.flags };
}

// ---------------------------------------------------------------------------------------------
// Verdict: the model's answer, held to the floor the rules set.
// ---------------------------------------------------------------------------------------------

export interface JobDecision {
  verdict: Verdict;
  reason: string;
  source: FinalVerdict["source"];
  note: string | undefined;
  flags: RuleId[];
  listFirst: boolean;
  /** The reviewer's risk (`low`, `med` or `high`), when it gave one. */
  risk?: string;
  /** False when the job has no verdict worth keeping (tests could not run): it is not recorded, so a later run retries it. */
  finished: boolean;
}

function firstLine(value: string): string {
  const line = value.split(/\r?\n/).find((candidate) => candidate.trim() !== "");
  return (line ?? "no output").trim().slice(0, 200);
}

function unfinished(reason: string): JobDecision {
  return { verdict: "review", reason, source: "rules", note: reason, flags: [], listFirst: false, finished: false };
}

function reasonFor(final: FinalVerdict, pre: PreVerdict, modelReason: unknown): string {
  if (final.source === "model" && typeof modelReason === "string" && modelReason.trim() !== "") {
    return modelReason.trim();
  }
  const fired = pre.reasons.filter((rule) => rule.verdict === final.verdict).map((rule) => rule.reason);
  return fired.length > 0 ? fired.join("; ") : (final.note ?? "no reason given");
}

/**
 * Runs the rules on the job facts and holds the reviewer's `modelContent` to them (`enforceVerdict`).
 * `modelUnfinished` is why a model call of the job was left unfinished, when one was: the job is then not finished.
 */
export function decideJob(facts: JobFacts | undefined, modelContent: unknown, modelUnfinished?: string): JobDecision {
  if (facts === undefined) {
    return unfinished("the job facts could not be read, so the verdict rules could not run");
  }
  if (modelUnfinished !== undefined) {
    return unfinished(`a model call was left unfinished: ${modelUnfinished}`);
  }
  if (facts.tests.result === "error") {
    return unfinished(`the tests gave no result: ${firstLine(facts.tests.outputTail)}`);
  }
  const outcome: TestOutcome = facts.tests.result;
  const pre = preVerdict({ outcome }, facts.job.jump, facts.job.security, facts.changelogFlags);
  const model = isRecord(modelContent) ? modelContent : {};
  const risk = text(model, "risk")?.trim().toLowerCase();
  const final = enforceVerdict(model.verdict, pre);
  return {
    verdict: final.verdict,
    reason: reasonFor(final, pre, model.reason),
    source: final.source,
    note: final.note,
    flags: pre.flags,
    listFirst: pre.listFirst,
    ...(risk === undefined ? {} : { risk }),
    finished: true,
  };
}

/** Writes a finished job to the ledger. Returns undefined for a job that is not finished. */
export function recordFinishedJob(
  ledger: Pick<Ledger, "record">,
  baseSha: string,
  facts: JobFacts,
  decision: JobDecision,
): LedgerEntry | undefined {
  if (!decision.finished) {
    return undefined;
  }
  return ledger.record({
    jobId: facts.job.jobId,
    baseSha,
    verdict: decision.verdict,
    reason: decision.reason,
    branch: facts.branch,
    fromVersion: facts.job.fromVersion,
    ...(facts.job.security === null ? {} : { securityFix: true }),
    ...(facts.tests.durationMs === undefined ? {} : { testMs: facts.tests.durationMs }),
    ...(decision.risk === undefined ? {} : { risk: decision.risk }),
  });
}

/** The reviewer's answer after enforcement: what the reporter reads as `nodes.reviewer.content`. */
export function decisionContent(modelContent: unknown, decision: JobDecision): JsonObject {
  const content: JsonObject = {
    verdict: decision.verdict,
    reason: decision.reason,
    source: decision.source,
    flags: [...decision.flags],
    listFirst: decision.listFirst,
    finished: decision.finished,
  };
  if (decision.note !== undefined) {
    content.note = decision.note;
  }
  const risk = isRecord(modelContent) ? modelContent.risk : undefined;
  if (typeof risk === "string") {
    content.risk = risk;
  }
  return content;
}

function replaceContent(output: unknown, content: JsonObject): JsonObject {
  const parsed = parseJsonText(output);
  return isRecord(parsed) && "content" in parsed ? { ...(parsed as JsonObject), content } : content;
}

type AfterNode = NonNullable<WorkflowStepHooks["afterNode"]>;

export interface ReviewerHookDeps {
  ledger: Pick<Ledger, "record">;
  /** The commit the scan judged; read lazily, only for a finished job. */
  baseSha: () => Promise<string>;
  logger: Pick<RunLogger, "log">;
  /** Why a model call of the job was left unfinished (rate-limited or busy), when it was. */
  unfinishedReason?: (jobId: string) => string | undefined;
}

/** The `afterNode` hook of the reviewer step: enforces the verdict floor, records the job, replaces the step output. */
export function createReviewerHook(deps: ReviewerHookDeps): AfterNode {
  return async (ctx, outcome) => {
    if (ctx.node.id !== REVIEWER_NODE) {
      return undefined;
    }
    const facts = readReviewInput(ctx.nodeInput);
    const modelContent = contentOf(outcome.output);
    const modelUnfinished = facts === undefined ? undefined : deps.unfinishedReason?.(facts.job.jobId);
    const decision = decideJob(facts, modelContent, modelUnfinished);
    if (facts !== undefined && decision.finished) {
      recordFinishedJob(deps.ledger, await deps.baseSha(), facts, decision);
    }
    deps.logger.log({
      event: "STEP END",
      agent: REVIEWER_NODE,
      job: facts?.job.jobId,
      step: "verdict",
      outcome: decision.finished ? decision.verdict.toUpperCase() : "UNFINISHED",
      message: decision.note,
    });
    return { output: replaceContent(outcome.output, decisionContent(modelContent, decision)) };
  };
}

// ---------------------------------------------------------------------------------------------
// Run log: one line per step start and end, handoff and error.
// ---------------------------------------------------------------------------------------------

type EventToLog = (event: AgentWorkflowStreamEvent) => LogEvent | undefined;

function nodeOf(event: AgentWorkflowStreamEvent): string {
  return event.nodeId ?? "workflow";
}

function whereOf(event: AgentWorkflowStreamEvent): string {
  return [...(event.path ?? []), event.nodeId].filter((part): part is string => part !== undefined).join("/");
}

function durationOf(event: AgentWorkflowStreamEvent): number | undefined {
  const { step } = event;
  return step === undefined ? undefined : Date.parse(step.endedAt) - Date.parse(step.startedAt);
}

/** The error of an event, short and redacted: a provider's whole error body does not belong in the log. */
function errorOf(event: AgentWorkflowStreamEvent): string | undefined {
  return event.error === undefined ? undefined : shortError(event.error);
}

function handoffOf(event: AgentWorkflowStreamEvent): LogEvent | undefined {
  const from = event.currentNodeIds ?? [];
  const to = event.nextNodeIds ?? [];
  if (to.length === 0) {
    return undefined;
  }
  return { event: "HANDOFF", agent: "workflow", step: whereOf(event), message: `${from.join(", ")} -> ${to.join(", ")}` };
}

const EVENT_LOGS: Partial<Record<AgentWorkflowStreamEventKind, EventToLog>> = {
  "workflow.started": (e) => ({ event: "RUN START", agent: "workflow", step: whereOf(e), message: e.workflowId }),
  "workflow.step.started": (e) => ({ event: "STEP START", agent: nodeOf(e), step: whereOf(e), message: e.nodeKind }),
  "workflow.step.finished": (e) => ({
    event: "STEP END",
    agent: nodeOf(e),
    step: whereOf(e),
    outcome: "OK",
    durationMs: durationOf(e),
  }),
  "workflow.step.retrying": (e) => ({
    event: "ERROR",
    agent: nodeOf(e),
    step: whereOf(e),
    outcome: "RETRY",
    message: errorOf(e),
  }),
  "workflow.step.failed": (e) => ({
    event: "ERROR",
    agent: nodeOf(e),
    step: whereOf(e),
    outcome: "FAILED",
    durationMs: durationOf(e),
    message: errorOf(e),
  }),
  "workflow.step.waiting": (e) => ({ event: "STOPPED", agent: nodeOf(e), step: whereOf(e), outcome: "WAITING" }),
  "workflow.checkpointed": handoffOf,
  "workflow.subgraph.checkpointed": handoffOf,
  "workflow.waiting": (e) => ({ event: "STOPPED", agent: "workflow", step: whereOf(e), outcome: "WAITING" }),
  "workflow.failed": (e) => ({ event: "ERROR", agent: "workflow", step: whereOf(e), outcome: "FAILED", message: errorOf(e) }),
};

/** The run-log line for a runner event, or undefined for an event the log leaves out (model stream chunks, ...). */
export function logEventFor(event: AgentWorkflowStreamEvent): LogEvent | undefined {
  return EVENT_LOGS[event.kind]?.(event);
}

// ---------------------------------------------------------------------------------------------
// Run store: every checkpoint is appended as it is made; the finished run replaces the record.
// ---------------------------------------------------------------------------------------------

export type RunStore = WorkflowRunStore & Required<Pick<WorkflowRunStore, "appendCheckpoint">>;

function statusOfPhase(phase: AgentWorkflowCheckpoint["phase"]): AgentWorkflowRunOutput["status"] {
  if (phase === "failed") {
    return "failed";
  }
  return phase === "finished" ? "succeeded" : "waiting";
}

interface CheckpointSaverOptions {
  store: RunStore;
  workflow: AgentWorkflow;
  input: AgentWorkflowRunInput;
  startedAt: string;
  /** The record to keep appending to (a resumed run); the run's own id when absent. */
  recordId?: string | undefined;
}

type OnCheckpoint = NonNullable<ConstructorParameters<typeof AgentWorkflowRunner>[0]>["onCheckpoint"];

/** Appends each checkpoint of the top-level run to the store. Checkpoints of child runs are left to their parent step. */
function createCheckpointSaver(options: CheckpointSaverOptions): NonNullable<OnCheckpoint> {
  let recordId = options.recordId;
  let first = recordId === undefined;
  return async (checkpoint, context) => {
    if (context.workflowId !== options.workflow.id) {
      return;
    }
    recordId ??= context.workflowRunId;
    await options.store.appendCheckpoint({
      workflow: options.workflow,
      input: options.input,
      runId: recordId,
      workflowId: context.workflowId,
      traceId: context.traceId,
      status: statusOfPhase(checkpoint.phase),
      startedAt: options.startedAt,
      endedAt: checkpoint.createdAt,
      supersteps: checkpoint.superstep + 1,
      checkpoint,
      isFirst: first,
    });
    first = false;
  };
}

/**
 * The newest stored run that stopped before it finished (status `waiting`: a crash, a drain or a
 * breakpoint left its last checkpoint behind). A `failed` run is not picked up on its own.
 */
export async function findUnfinishedRun(store: Pick<WorkflowRunStore, "list">): Promise<WorkflowRunRecord | undefined> {
  const waiting = await store.list("waiting");
  return waiting
    .filter((record) => record.workflowId === WORKFLOW_ID && record.run.checkpoints.length > 0)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

// ---------------------------------------------------------------------------------------------
// Wiring.
// ---------------------------------------------------------------------------------------------

export interface RunOptions {
  config: NightWatchConfig;
  /** The run store file. Defaults to `state/workflow-runs.json`. Ignored when `store` is given. */
  storePath?: string;
  store?: RunStore;
  /** Name of the run in logs and the report. Defaults to a timestamp. A resume keeps the name of the run it continues. */
  runId?: string;
  /** Folder of the run log. Defaults to `runs`. */
  logDir?: string;
  /** Ledger file. Defaults to `state/ledger.json`. */
  ledgerFile?: string;
  /** Defaults to the workflow file next to this module (a resume defaults to the stored definition). */
  workflow?: AgentWorkflow;
  env?: Env;
  /** Replaceable in tests. */
  createProvider?: (modelId: string, options: { apiKey: string }) => ModelProvider;
  /** Retry settings of the model calls, replaceable in tests (a fake clock). */
  modelCall?: ModelRuntimeOptions["callOptions"];
  /** What the shift counts across its runs (model calls, scanned jobs). Off when absent. */
  tally?: ShiftTally;
  /** Replaceable in tests; defaults to `git rev-parse HEAD` in the target. */
  readBaseSha?: (repo: string) => Promise<string>;
  signal?: AbortSignal;
  /** Asks the run to stop cleanly after the current superstep (it returns `waiting` and can be resumed). */
  drain?: AbortSignal;
  /** Replaceable in tests; defaults to `WORKFLOW_TOOLS`. */
  tools?: readonly ToolDefinition[];
  /** What the team remembered: facts are recorded from tool results. Off when absent. */
  memory?: TeamMemory;
}

export interface RunResult {
  /** The name of the run in logs and the report. */
  runId: string;
  /** The id of the run's record in the store. */
  recordId: string;
  output: AgentWorkflowRunOutput;
  logPath: string;
}

/** Every tool the workflow's steps and agents call. */
export const WORKFLOW_TOOLS: readonly ToolDefinition[] = [
  scanDependenciesTool,
  prepareWorktreeTool,
  applyUpgradeTool,
  fetchChangelogTool,
  runTestsTool,
  writeReportTool,
] as unknown as readonly ToolDefinition[];

export function registerTools(registry: Pick<ToolRegistry, "register">, tools: readonly ToolDefinition[] = WORKFLOW_TOOLS): void {
  for (const definition of tools) {
    registry.register(definition);
  }
}

export function loadWorkflow(file: string = WORKFLOW_FILE): AgentWorkflow {
  return JSON.parse(readFileSync(file, "utf8")) as AgentWorkflow;
}

// ---------------------------------------------------------------------------------------------
// Team memory: facts are recorded from the results of the tools that teach them.
// ---------------------------------------------------------------------------------------------

type Execute = (input: unknown, ...rest: unknown[]) => unknown;

/** Tools whose results can teach the team something. */
const TEACHING_TOOLS: readonly string[] = ["run_tests", "apply_upgrade"];

function jobIdOf(input: unknown): string | undefined {
  return isRecord(input) ? text(input, "jobId") : undefined;
}

export interface MemoryToolDeps {
  memory: Pick<TeamMemory, "remember" | "recall">;
  /** Name of the target repository, as it appears in a fact. */
  repo: string;
  logger: Pick<RunLogger, "log">;
}

function warnMemory(deps: Pick<MemoryToolDeps, "logger">, message: string): void {
  deps.logger.log({ event: "ERROR", agent: "memory", outcome: "WARNING", message });
}

/**
 * Remembers what a teaching tool's result shows. The tester's result also carries the memories about
 * the job's package (the flaky fact just recorded included), so the reviewer, whose input holds that
 * result, sees them. A memory failure is logged and the result goes on as it is.
 */
function learnFrom(tool: string, input: unknown, result: unknown, deps: MemoryToolDeps): unknown {
  const jobId = jobIdOf(input);
  if (jobId === undefined) {
    return result;
  }
  try {
    const { pkg } = parseJobId(jobId);
    recordToolOutcome(deps.memory, { tool, pkg, repo: deps.repo, result }, (message) => warnMemory(deps, message));
    return tool === "run_tests" ? withMemories(result, memoryLines(deps.memory.recall(pkg))) : result;
  } catch (error) {
    warnMemory(deps, `could not use memory for job ${JSON.stringify(jobId)}: ${messageOf(error)}`);
    return result;
  }
}

/** The same tools, with the teaching ones learning from their results (see `learnFrom`). */
export function withMemory(tools: readonly ToolDefinition[], deps: MemoryToolDeps): ToolDefinition[] {
  return tools.map((definition) => {
    if (!TEACHING_TOOLS.includes(definition.name)) {
      return definition;
    }
    const run = definition.execute as unknown as Execute;
    const execute = async (input: unknown, ...rest: unknown[]): Promise<unknown> =>
      learnFrom(definition.name, input, await Reflect.apply(run, definition, [input, ...rest]), deps);
    return { ...definition, execute } as unknown as ToolDefinition;
  });
}

const JOB_NODE = "job";

export interface MemoryHookDeps {
  memory: Pick<TeamMemory, "recall">;
  logger: Pick<RunLogger, "log">;
}

/**
 * The `afterNode` hook of the job's input step: adds the memories about the job's package to the job, which
 * is the Upgrader's input. A job that cannot be read, or a package nobody remembers anything about, passes unchanged.
 */
export function createMemoryHook(deps: MemoryHookDeps): AfterNode {
  return (ctx, outcome) => {
    if (ctx.node.id !== JOB_NODE) {
      return undefined;
    }
    try {
      const job = readJob(outcome.output);
      const output = job === undefined ? outcome.output : withMemories(outcome.output, memoryLines(deps.memory.recall(job.pkg)));
      return output === outcome.output ? undefined : { output: output as JsonObject };
    } catch (error) {
      warnMemory(deps, `could not recall memories for the upgrader: ${messageOf(error)}`);
      return undefined;
    }
  };
}

/** The run's tools: `options.tools` (or the defaults), taught by the team memory when the run has one. */
function toolsFor(options: RunOptions, logger: RunLogger): readonly ToolDefinition[] | undefined {
  const { memory } = options;
  if (memory === undefined) {
    return options.tools;
  }
  // The default report tool lists what the team remembered; a caller's own tools bring their own.
  const base =
    options.tools ??
    WORKFLOW_TOOLS.map((definition) =>
      definition.name === writeReportTool.name ? (createReportTool({ memories: () => memory.notes() }) as unknown as ToolDefinition) : definition,
    );
  return withMemory(base, { memory, repo: path.basename(options.config.targetRepo), logger });
}

function defaultRunId(now: Date = new Date()): string {
  return `night-watch-${now.toISOString().replaceAll(/\D/g, "").slice(0, 17)}`;
}

function openStore(options: RunOptions): RunStore {
  return options.store ?? new FileWorkflowRunStore(options.storePath ?? DEFAULT_STORE_FILE);
}

function baseShaOf(content: unknown): string | undefined {
  const parsed = parseJsonText(content);
  return isRecord(parsed) && parsed.ok === true ? text(parsed, "baseSha") : undefined;
}

/** The ids of the jobs a scan result lists. */
export function scannedJobIds(content: unknown): string[] {
  const parsed = parseJsonText(content);
  const jobs: unknown[] = isRecord(parsed) && Array.isArray(parsed.jobs) ? parsed.jobs : [];
  return jobs.map((job) => (isRecord(job) ? text(job, "jobId") : undefined)).filter((id): id is string => id !== undefined);
}

/** The commit the scan judged: noted when the scout step finishes, read from the target when a resume skipped that step. */
function createBaseShaSource(repo: string, read: (repo: string) => Promise<string>) {
  let known: string | undefined;
  return {
    remember(sha: string | undefined): void {
      known = sha ?? known;
    },
    async get(): Promise<string> {
      known ??= await read(repo);
      return known;
    },
  };
}

/** The first hook that replaces the output wins; each hook answers for its own step only. */
function chainAfterNode(...hooks: (AfterNode | undefined)[]): AfterNode {
  return async (ctx, outcome) => {
    for (const hook of hooks) {
      const replacement = await hook?.(ctx, outcome);
      if (replacement !== undefined) {
        return replacement;
      }
    }
    return undefined;
  };
}

function createStepHooks(
  options: RunOptions,
  ledger: Ledger,
  logger: RunLogger,
  models: Pick<ModelRuntime, "unfinishedReason">,
): WorkflowStepHooks {
  const baseSha = createBaseShaSource(options.config.targetRepo, options.readBaseSha ?? readBaseSha);
  return {
    // The scout runs against the configured target, not whatever night-watch.config.json says.
    beforeToolNode: (ctx) =>
      ctx.toolName === SCAN_TOOL
        ? { arguments: { targetRepo: options.config.targetRepo, maxJobs: options.config.maxJobsPerRun } }
        : undefined,
    afterToolNode: (ctx, result) => {
      if (ctx.toolName === SCAN_TOOL) {
        baseSha.remember(baseShaOf(result.content));
        options.tally?.recordScanned(scannedJobIds(result.content));
      }
    },
    afterNode: chainAfterNode(
      createReviewerHook({ ledger, baseSha: () => baseSha.get(), logger, unfinishedReason: models.unfinishedReason }),
      options.memory === undefined ? undefined : createMemoryHook({ memory: options.memory, logger }),
    ),
  };
}

interface Session {
  runner: AgentWorkflowRunner;
  store: RunStore;
  logger: RunLogger;
}

interface SessionPlan {
  runId: string;
  workflow: AgentWorkflow;
  input: AgentWorkflowRunInput;
  store: RunStore;
  recordId?: string;
}

function openSession(options: RunOptions, plan: SessionPlan): Session {
  const logger = createRunLogger({ runId: plan.runId, dir: options.logDir });
  const ledger = loadLedger({ file: options.ledgerFile, logger });
  const models = createModelRuntime({
    config: options.config,
    env: options.env,
    logger,
    createProvider: options.createProvider,
    callOptions: options.modelCall,
    onModelCall: () => options.tally?.recordModelCall(),
  });
  registerTools(models.runtime.tools, toolsFor(options, logger));
  const runner = new AgentWorkflowRunner({
    runtime: models.runtime,
    agents: Object.values(loadAgents(options.config)),
    durability: "sync",
    onEvent: (event) => {
      const entry = logEventFor(event);
      if (entry !== undefined) {
        logger.log(entry);
      }
    },
    onCheckpoint: createCheckpointSaver({
      store: plan.store,
      workflow: plan.workflow,
      input: plan.input,
      startedAt: new Date().toISOString(),
      recordId: plan.recordId,
    }),
    stepHooks: createStepHooks(options, ledger, logger, models),
  });
  return { runner, store: plan.store, logger };
}

function withSignals(input: AgentWorkflowRunInput, options: RunOptions): AgentWorkflowRunInput {
  return {
    ...input,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.drain === undefined ? {} : { drain: options.drain }),
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function settle(
  session: Session,
  plan: SessionPlan,
  run: () => Promise<AgentWorkflowRunOutput>,
  createdAt?: string,
): Promise<RunResult> {
  let output: AgentWorkflowRunOutput;
  try {
    output = await run();
  } catch (error) {
    session.logger.log({ event: "ERROR", agent: "workflow", outcome: "FAILED", message: shortError(messageOf(error)) });
    throw error;
  }
  const recordId = plan.recordId ?? output.id;
  await session.store.save({
    workflow: plan.workflow,
    input: plan.input,
    run: { ...output, id: recordId },
    metadata: { runId: plan.runId },
    createdAt,
  });
  return { runId: plan.runId, recordId, output, logPath: session.logger.logPath };
}

/** Starts a new run of the night-watch workflow. Resolves with the run's output, whatever its status. */
export async function startRun(options: RunOptions): Promise<RunResult> {
  const runId = options.runId ?? defaultRunId();
  const workflow = options.workflow ?? loadWorkflow();
  const input: AgentWorkflowRunInput = {
    input: { runId, targetRepo: options.config.targetRepo },
    metadata: { runId },
  };
  const plan: SessionPlan = { runId, workflow, input, store: openStore(options) };
  const session = openSession(options, plan);
  session.logger.log({ event: "RUN START", agent: "workflow", message: `${workflow.id} ${runId}` });
  return settle(session, plan, () => session.runner.run(workflow, withSignals(input, options)));
}

/**
 * The night-watch run id (the name of the run's log files) of a stored record. A run that was
 * killed has only the records the checkpoint saver appended, which carry no `metadata`: its
 * name is then in the run input that `startRun` stored. The record id is the last resort.
 */
export function runIdOf(record: WorkflowRunRecord): string {
  const fromInput = record.input.input;
  if (typeof fromInput === "object" && fromInput !== null && !Array.isArray(fromInput)) {
    const named = (fromInput as { runId?: unknown }).runId;
    if (typeof named === "string" && named !== "") {
      return named;
    }
  }
  const stored = record.metadata?.runId;
  return typeof stored === "string" && stored !== "" ? stored : record.id;
}

/** Continues a stored run from its latest checkpoint; steps that finished are not run again. */
export async function resumeRun(runId: string, options: RunOptions): Promise<RunResult> {
  const store = openStore(options);
  const record = await store.get(runId);
  if (record === undefined) {
    throw new Error(`No stored run ${JSON.stringify(runId)}`);
  }
  const checkpoint = workflowRunCheckpoint(record, "latest");
  const workflow = options.workflow ?? record.workflow;
  const plan: SessionPlan = { runId: runIdOf(record), workflow, input: record.input, store, recordId: record.id };
  const session = openSession(options, plan);
  session.logger.log({
    event: "RESUMED",
    agent: "workflow",
    message: `${workflow.id} from superstep ${checkpoint.superstep + 1} of ${record.id}`,
  });
  return settle(
    session,
    plan,
    () =>
      session.runner.resume(workflow, withSignals(record.input, options), {
        checkpoint,
        previousSteps: record.run.steps,
        previousCheckpoints: record.run.checkpoints,
        runId: record.id,
      }),
    record.createdAt,
  );
}
