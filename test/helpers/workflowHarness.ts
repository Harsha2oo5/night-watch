// Test harness for the whole night-watch workflow: a fixture repo in a temp dir, a fake model
// that answers for each agent, and stubbed tools. Nothing here needs Docker or the network.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileWorkflowRunStore,
  tool,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { parseConfig, type NightWatchConfig } from "../../src/core/config.js";
import { loadLedger } from "../../src/core/ledger.js";
import { createReportTool, type ReportJob } from "../../src/tools/report.js";
import { AUDIT_COMMAND, OUTDATED_COMMAND, createScanTool } from "../../src/tools/scan.js";
import type { SandboxResult } from "../../src/tools/sandbox.js";
import { createTesterTool } from "../../src/tools/tester.js";
import { branchName, jobSlug } from "../../src/tools/worktree.js";
import type { RunOptions, RunStore } from "../../src/workflow/run.js";

export const SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
export const RUN_NAME = "night-watch-e2e";
export const REPORT_DATE = "2026-12-18";

export const EXPRESS = "express@5.1.0";
export const LODASH = "lodash@4.17.21";

/** A fake `npm outdated` with three patch upgrades, for runs that need three jobs. */
export const THREE_JOBS = {
  express: { current: "4.19.0", wanted: "4.21.2", latest: "4.21.2" },
  lodash: { current: "4.17.20", wanted: "4.17.21", latest: "4.17.21" },
  zod: { current: "3.23.0", wanted: "3.23.8", latest: "3.23.8" },
};

/** Packages the fake `npm outdated` lists: a major jump and a patch with a security fix. */
const OUTDATED = {
  express: { current: "4.19.0", wanted: "4.21.2", latest: "5.1.0" },
  lodash: { current: "4.17.20", wanted: "4.17.21", latest: "4.17.21" },
};
const AUDIT = {
  vulnerabilities: {
    lodash: { severity: "high", via: [{ source: 1, url: "https://github.com/advisories/GHSA-abcd-efgh-ijkl" }] },
  },
};

export interface Calls {
  scan: number;
  worktree: number;
  upgrade: number;
  changelog: number;
  /** Sandbox runs of the tester: install, build and test for each job. */
  testSteps: number;
  models: { upgrader: number; reviewer: number; reporter: number };
  /** Every worktree, upgrade and tester step in order, as `<kind>:<jobId>`, kinds worktree, upgrade, reset, test (the job is the one the last worktree call named). */
  events: string[];
}

export interface HarnessOptions {
  /** What `npm outdated` lists. Defaults to express and lodash; `{}` gives a run with no jobs. */
  outdated?: Record<string, unknown>;
  /** Called on every tester sandbox run, e.g. to stop the run while the jobs are running. */
  onTestStep?: (calls: Calls) => void | Promise<void>;
  /** Called with each `<kind>:<jobId>` event as it is recorded in `calls.events` (the plug-test demo journals them). */
  onEvent?: (event: string) => void;
  /** Use this folder instead of a new temp folder, so a second process can open the same state. */
  dir?: string;
  /** Key of the encrypted run store (base64, 32 bytes). Random when absent; a second process must use the same one. */
  storeKey?: string;
}

export interface Harness {
  dir: string;
  repo: string;
  config: NightWatchConfig;
  store: RunStore;
  storeFile: string;
  ledgerFile: string;
  reportsDir: string;
  logDir: string;
  calls: Calls;
  tools: readonly ToolDefinition[];
  /** Options of a run in this harness; `extra` overrides any of them. */
  options(extra?: Partial<RunOptions>): RunOptions;
  reportFile(): string;
  cleanup(): void;
}

function sandboxResult(stdoutTail: string, exitCode = 0): SandboxResult {
  return { exitCode, durationMs: 5, timedOut: false, stdoutTail, stderrTail: "" };
}

/** `npm … | base64 -w0 | tr -d '='`: the scan reads the JSON as one unpadded base64 line. */
function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64").replaceAll("=", "");
}

const ANNOTATIONS = { risk: "low", destructive: false, readOnly: false, idempotent: true, openWorld: false } as const;

/** The worktree the fake prepare_worktree makes for a job. */
function worktreeOf(dir: string, jobId: string): string {
  return path.join(dir, "work", jobSlug(jobId));
}

function stubTools(dir: string, config: NightWatchConfig, calls: Calls, options: HarnessOptions): readonly ToolDefinition[] {
  const ledgerFile = path.join(dir, "state", "ledger.json");
  const outdated = options.outdated ?? OUTDATED;
  // Jobs run one at a time: the job of a tester step is the one whose worktree was prepared last, or the tester's own.
  let currentJob = "none";
  const record = (event: string): void => {
    calls.events.push(event);
    options.onEvent?.(event);
  };
  const scan = createScanTool({
    loadSettings: () => ({ targetRepo: config.targetRepo, maxJobsPerRun: config.maxJobsPerRun }),
    openLedger: () => loadLedger({ file: ledgerFile }),
    readBaseSha: () => Promise.resolve(SHA),
    sandbox: (_cwd, command) => {
      if (command === OUTDATED_COMMAND) {
        calls.scan += 1;
        return Promise.resolve(sandboxResult(encode(outdated)));
      }
      return Promise.resolve(command === AUDIT_COMMAND ? sandboxResult(encode(AUDIT)) : sandboxResult("", 1));
    },
  });
  const worktree = tool<{ jobId: string }, { worktreePath: string; branch: string; baseSha: string }>({
    name: "prepare_worktree",
    description: "Stub: the worktree path and branch of a job, without git.",
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string", minLength: 1 } },
      required: ["jobId"],
      additionalProperties: false,
    },
    annotations: { title: "Prepare the job's worktree (stub)", ...ANNOTATIONS },
    execute: ({ jobId }) => {
      calls.worktree += 1;
      currentJob = jobId;
      record(`worktree:${jobId}`);
      return Promise.resolve({ worktreePath: worktreeOf(dir, jobId), branch: branchName(jobId), baseSha: SHA });
    },
  });
  const upgrade = tool<{ jobId: string; worktreePath: string }, { ok: true; commit: string; message: string }>({
    name: "apply_upgrade",
    description: "Stub: pretends the upgrade was installed and committed.",
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string", minLength: 1 }, worktreePath: { type: "string", minLength: 1 } },
      required: ["jobId", "worktreePath"],
      additionalProperties: false,
    },
    annotations: { title: "Upgrade one package (stub)", ...ANNOTATIONS },
    execute: ({ jobId }) => {
      calls.upgrade += 1;
      record(`upgrade:${jobId}`);
      return Promise.resolve({ ok: true, commit: "c0ffee", message: `night-watch: ${jobId}` });
    },
  });
  const changelog = tool<
    { pkg: string; from: string; to: string },
    { notes: string; breakingFlags: string[]; source: "github-releases" }
  >({
    name: "fetch_changelog",
    description: "Stub: release notes without the network.",
    inputSchema: {
      type: "object",
      properties: { pkg: { type: "string" }, from: { type: "string" }, to: { type: "string" } },
      required: ["pkg", "from", "to"],
      additionalProperties: false,
    },
    annotations: { title: "Fetch the changelog (stub)", ...ANNOTATIONS },
    execute: ({ pkg }) => {
      calls.changelog += 1;
      const breaking = pkg === "express";
      return Promise.resolve({
        notes: breaking ? "Removed res.sendfile." : "Fixed a bug.",
        breakingFlags: breaking ? ["removed"] : [],
        source: "github-releases",
      });
    },
  });
  const tests = createTesterTool({
    resetWorktree: () => {
      record(`reset:${currentJob}`);
      return Promise.resolve();
    },
    loadSettings: () => ({ commands: config.commands, retryFlakyOnce: config.retryFlakyOnce }),
    sandbox: async () => {
      calls.testSteps += 1;
      record(`test:${currentJob}`);
      await options.onTestStep?.(calls);
      return sandboxResult("ok");
    },
  });
  const report = createReportTool({ reportsDir: path.join(dir, "reports"), now: () => new Date(`${REPORT_DATE}T03:00:00Z`) });
  // A resumed job skips its worktree step, so the tester names its own job.
  const testsOfJob = {
    ...tests,
    execute: (input: { jobId: string }, ...rest: unknown[]) => {
      currentJob = input.jobId;
      return (tests.execute as (...args: unknown[]) => unknown)(input, ...rest);
    },
  };
  return [scan, worktree, upgrade, changelog, testsOfJob, report] as unknown as readonly ToolDefinition[];
}

// ---------------------------------------------------------------------------------------------
// The fake model: one scripted answer per agent turn.
// ---------------------------------------------------------------------------------------------

function textOf(request: ModelRequest): string {
  return request.messages
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
    .join("\n");
}

/** A string value of `key` anywhere in the prompt, whether the JSON around it is escaped or not. */
function fieldOf(text: string, key: string): string {
  const found = new RegExp(String.raw`${key}\\*":\s*\\*"([^"\\]+)`).exec(text);
  if (found?.[1] === undefined) {
    throw new Error(`the fake model could not find "${key}" in its prompt: ${text.slice(0, 300)}`);
  }
  return found[1];
}

function toolTurns(request: ModelRequest): number {
  return request.messages.filter((message) => message.role === "tool").length;
}

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, name, arguments: args as ToolCall["arguments"] };
}

function answer(content: unknown): ModelResponse {
  return { content: JSON.stringify(content) };
}

function upgraderTurn(request: ModelRequest, dir: string): ModelResponse {
  const prompt = textOf(request);
  const jobId = fieldOf(prompt, "jobId");
  const turn = toolTurns(request);
  if (turn === 0) {
    return { content: "", toolCalls: [call("u1", "prepare_worktree", { jobId })] };
  }
  if (turn === 1) {
    return { content: "", toolCalls: [call("u2", "apply_upgrade", { jobId, worktreePath: worktreeOf(dir, jobId) })] };
  }
  if (turn === 2) {
    const pkg = fieldOf(prompt, "pkg");
    const from = fieldOf(prompt, "fromVersion");
    const to = fieldOf(prompt, "toVersion");
    return { content: "", toolCalls: [call("u3", "fetch_changelog", { pkg, from, to })] };
  }
  const flags = jobId === EXPRESS ? ["removed"] : [];
  return answer({ branch: branchName(jobId), changelogSummary: "Stubbed notes.", breakingFlags: flags });
}

/** Always says `safe`: the rules must raise it where the job calls for it. */
function reviewerTurn(): ModelResponse {
  return answer({ verdict: "safe", reason: "looks fine", risk: "low" });
}

function reporterTurn(request: ModelRequest, ledgerFile: string, reportFile: string): ModelResponse {
  if (toolTurns(request) > 0) {
    return answer({ reportPath: reportFile, notes: "Wrote the morning report." });
  }
  const entries = loadLedger({ file: ledgerFile }).list();
  const jobs: ReportJob[] = entries.map((entry) => {
    const at = entry.jobId.lastIndexOf("@");
    return {
      package: entry.jobId.slice(0, at),
      from: "installed",
      to: entry.jobId.slice(at + 1),
      verdict: entry.verdict,
      reason: entry.reason,
      branch: entry.branch,
    };
  });
  const summary = { jobsDone: entries.length, unfinished: 0, skipped: 0, durationMs: 1000 };
  return { content: "", toolCalls: [call("r1", "write_report", { runId: RUN_NAME, jobs, summary })] };
}

function fakeProvider(id: string, harness: { dir: string; calls: Calls; ledgerFile: string; reportFile: string }): ModelProvider {
  return {
    id,
    supports: ["text"],
    generate(request: ModelRequest): Promise<ModelResponse> {
      const agent = request.agent.id;
      if (agent === "night-watch-upgrader") {
        harness.calls.models.upgrader += 1;
        return Promise.resolve(upgraderTurn(request, harness.dir));
      }
      if (agent === "night-watch-reviewer") {
        harness.calls.models.reviewer += 1;
        return Promise.resolve(reviewerTurn());
      }
      if (agent === "night-watch-reporter") {
        harness.calls.models.reporter += 1;
        return Promise.resolve(reporterTurn(request, harness.ledgerFile, harness.reportFile));
      }
      return Promise.reject(new Error(`the fake model has no answer for agent ${agent}`));
    },
  };
}

// ---------------------------------------------------------------------------------------------

export function createHarness(options: HarnessOptions = {}): Harness {
  const dir = options.dir ?? mkdtempSync(path.join(tmpdir(), "night-watch-e2e-"));
  const savedKey = process.env.OMEGA_STORE_KEY;
  // The run store encrypts its file: a throwaway key keeps the test off the key file in the user's Omega home.
  process.env.OMEGA_STORE_KEY = options.storeKey ?? randomBytes(32).toString("base64");

  const repo = path.join(dir, "target");
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0", dependencies: { express: "^4.19.0", lodash: "^4.17.20" } }),
  );
  writeFileSync(path.join(repo, "index.js"), "module.exports = {};\n");

  const config = parseConfig({ targetRepo: repo }, dir);
  const calls: Calls = { scan: 0, worktree: 0, upgrade: 0, changelog: 0, testSteps: 0, models: { upgrader: 0, reviewer: 0, reporter: 0 }, events: [] };
  const ledgerFile = path.join(dir, "state", "ledger.json");
  const reportsDir = path.join(dir, "reports");
  const logDir = path.join(dir, "runs");
  const reportFile = (): string => path.join(reportsDir, `${REPORT_DATE}-${RUN_NAME}.md`);
  const storeFile = path.join(dir, "state", "workflow-runs.json");
  const store = new FileWorkflowRunStore(storeFile) as RunStore;
  const tools = stubTools(dir, config, calls, options);

  return {
    dir,
    repo,
    config,
    store,
    storeFile,
    ledgerFile,
    reportsDir,
    logDir,
    calls,
    tools,
    reportFile,
    options: (extra = {}) => ({
      config,
      store,
      runId: RUN_NAME,
      logDir,
      ledgerFile,
      env: { GROQ_API_KEY: "test-key", GEMINI_API_KEY: "test-key" },
      createProvider: (modelId) => fakeProvider(modelId, { dir, calls, ledgerFile, reportFile: reportFile() }),
      readBaseSha: () => Promise.resolve(SHA),
      tools,
      ...extra,
    }),
    cleanup(): void {
      if (savedKey === undefined) {
        delete process.env.OMEGA_STORE_KEY;
      } else {
        process.env.OMEGA_STORE_KEY = savedKey;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
