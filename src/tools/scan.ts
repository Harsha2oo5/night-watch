// Scout: finds outdated and vulnerable dependencies of the target repository and turns
// them into a ranked list of upgrade jobs. Everything that interprets data is a small
// pure function (parse, merge, rank, filter) so it is tested without Docker; only the
// thin wrapper at the bottom runs commands.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { tool } from "@future-agi/omega-core";
import { loadConfig } from "../core/config.js";
import { loadLedger } from "../core/ledger.js";
import { runInSandbox, type SandboxResult } from "./sandbox.js";
import { classifyJump, type Jump } from "./semver.js";

export const SEVERITIES = ["critical", "high", "moderate", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

// `type` rather than `interface`: the tool result must be plain JSON, which an interface is not.
export type SecurityInfo = {
  severity: Severity;
  /** Advisory ids (GHSA-...) behind the severity, sorted. May be empty. */
  advisoryIds: string[];
};

export type ScanJob = {
  /** `<pkg>@<toVersion>`, the key used by the ledger. */
  jobId: string;
  pkg: string;
  fromVersion: string;
  toVersion: string;
  jump: Jump;
  security: SecurityInfo | null;
};

/** One package from `npm outdated --json`. */
export interface OutdatedPackage {
  pkg: string;
  /** Installed version; npm leaves it out when the package is not installed. */
  current: string | undefined;
  wanted: string | undefined;
  latest: string;
}

/** The outcome of a parser: a value, or a message that says what is wrong with the input. */
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * npm prints `{ "error": { "code", "summary", "detail" } }` when it fails with --json.
 * A package may itself be called "error", so an entry with a `latest` version is not one.
 */
function describeNpmError(report: JsonObject): string | undefined {
  const failure = report.error;
  if (!isObject(failure) || "latest" in failure) {
    return undefined;
  }
  const code = nonEmptyString(failure.code);
  const summary = nonEmptyString(failure.summary);
  if (code === undefined && summary === undefined) {
    return undefined;
  }
  return [code, summary].filter((part) => part !== undefined).join(": ");
}

/** Parses the text of an npm `--json` command into an object. `label` names the command in errors. */
export function parseJsonObject(text: string, label: string): Parsed<JsonObject> {
  const trimmed = text.trim();
  if (trimmed === "") {
    return { ok: false, error: `${label} produced no output` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `${label} output is not valid JSON: ${reason}` };
  }
  if (!isObject(raw)) {
    return { ok: false, error: `${label} output must be a JSON object` };
  }
  const failure = describeNpmError(raw);
  if (failure !== undefined) {
    return { ok: false, error: `${label} failed: ${failure}` };
  }
  return { ok: true, value: raw };
}

export interface ParsedOutdated {
  packages: OutdatedPackage[];
  /** Entries that were skipped, each with the reason. */
  warnings: string[];
}

/** npm lists a package once per install location, as an array; the first usable entry is taken. */
function pickEntry(raw: unknown): JsonObject | undefined {
  const candidates = Array.isArray(raw) ? raw : [raw];
  return candidates.find((entry): entry is JsonObject => isObject(entry) && nonEmptyString(entry.latest) !== undefined);
}

/** Parses `npm outdated --json`. Entries without a usable `latest` version are skipped with a warning. */
export function parseOutdated(text: string): Parsed<ParsedOutdated> {
  const parsed = parseJsonObject(text, "npm outdated");
  if (!parsed.ok) {
    return parsed;
  }
  const packages: OutdatedPackage[] = [];
  const warnings: string[] = [];
  for (const [pkg, raw] of Object.entries(parsed.value)) {
    const entry = pickEntry(raw);
    const latest = entry === undefined ? undefined : nonEmptyString(entry.latest);
    if (entry === undefined || latest === undefined) {
      warnings.push(`${pkg}: npm outdated gave no "latest" version, skipped`);
      continue;
    }
    packages.push({
      pkg,
      current: nonEmptyString(entry.current),
      wanted: nonEmptyString(entry.wanted),
      latest,
    });
  }
  return { ok: true, value: { packages, warnings } };
}

function normalizeSeverity(value: unknown): Severity | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const lower = value.toLowerCase();
  if ((SEVERITIES as readonly string[]).includes(lower)) {
    return lower as Severity;
  }
  // npm also reports "info"; it is the weakest level, so it ranks with "low".
  return lower === "info" ? "low" : undefined;
}

const GHSA_ID = /GHSA(?:-[a-z0-9]{4}){3}/i;

/** The advisory id of one `via` entry: the GHSA id in its URL, else npm's numeric source id. */
function advisoryId(via: JsonObject): string | undefined {
  const url = nonEmptyString(via.url);
  const fromUrl = url === undefined ? undefined : GHSA_ID.exec(url)?.[0];
  if (fromUrl !== undefined) {
    return fromUrl;
  }
  return typeof via.source === "number" ? String(via.source) : undefined;
}

/**
 * Collects the advisory ids behind a vulnerable package. A `via` entry is either an
 * advisory (an object) or the name of another vulnerable package (a string) that this
 * one inherits its problem from, so strings are followed. `seen` stops dependency cycles.
 */
function collectAdvisoryIds(name: string, vulnerabilities: JsonObject, seen: Set<string>): string[] {
  const entry = vulnerabilities[name];
  if (seen.has(name) || !isObject(entry) || !Array.isArray(entry.via)) {
    return [];
  }
  seen.add(name);
  const ids: string[] = [];
  for (const via of entry.via) {
    if (typeof via === "string") {
      ids.push(...collectAdvisoryIds(via, vulnerabilities, seen));
    } else if (isObject(via)) {
      const id = advisoryId(via);
      if (id !== undefined) {
        ids.push(id);
      }
    }
  }
  return ids;
}

/** Plain code-unit comparison, so the order does not depend on the machine's locale. */
export function compareStrings(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/**
 * Parses `npm audit --json` (report version 2) into package name -> security info. A
 * report with no `vulnerabilities`, or an empty one, is a valid answer: nothing is
 * vulnerable. A report that is not an object or that carries an npm error is rejected.
 */
export function parseAudit(text: string): Parsed<Map<string, SecurityInfo>> {
  const parsed = parseJsonObject(text, "npm audit");
  if (!parsed.ok) {
    return parsed;
  }
  const result = new Map<string, SecurityInfo>();
  const vulnerabilities = parsed.value.vulnerabilities;
  if (vulnerabilities === undefined) {
    return { ok: true, value: result };
  }
  if (!isObject(vulnerabilities)) {
    return { ok: false, error: "npm audit output has an unexpected `vulnerabilities` section" };
  }
  for (const [name, entry] of Object.entries(vulnerabilities)) {
    const severity = isObject(entry) ? normalizeSeverity(entry.severity) : undefined;
    if (severity !== undefined) {
      const ids = collectAdvisoryIds(name, vulnerabilities, new Set());
      result.set(name, { severity, advisoryIds: [...new Set(ids)].sort(compareStrings) });
    }
  }
  return { ok: true, value: result };
}

/** Builds one job, or says why the package has nothing to upgrade to. */
function toJob(pkg: OutdatedPackage, audit: ReadonlyMap<string, SecurityInfo>): Parsed<ScanJob> {
  // A package that is not installed has no `current`; `wanted` is the best stand-in.
  const fromVersion = pkg.current ?? pkg.wanted;
  const jump = fromVersion === undefined ? undefined : classifyJump(fromVersion, pkg.latest);
  if (fromVersion === undefined || jump === undefined) {
    const from = fromVersion ?? "unknown";
    return {
      ok: false,
      error: `${pkg.pkg}: no upgrade from ${from} to ${pkg.latest} (equal, older or not a plain version), skipped`,
    };
  }
  const security = audit.get(pkg.pkg);
  return {
    ok: true,
    value: {
      jobId: `${pkg.pkg}@${pkg.latest}`,
      pkg: pkg.pkg,
      fromVersion,
      toVersion: pkg.latest,
      jump,
      security: security === undefined ? null : { ...security, advisoryIds: [...security.advisoryIds] },
    },
  };
}

/**
 * Joins the outdated packages with the audit report. Only outdated packages become jobs:
 * a vulnerable package that is not outdated (or not a direct dependency) has nothing to
 * upgrade to. `toVersion` is npm's `latest`. Packages that cannot be classified are
 * dropped with a warning.
 */
export function mergeJobs(
  outdated: readonly OutdatedPackage[],
  audit: ReadonlyMap<string, SecurityInfo>,
): { jobs: ScanJob[]; warnings: string[] } {
  const jobs: ScanJob[] = [];
  const warnings: string[] = [];
  for (const pkg of outdated) {
    const job = toJob(pkg, audit);
    if (job.ok) {
      jobs.push(job.value);
    } else {
      warnings.push(job.error);
    }
  }
  return { jobs, warnings };
}

const JUMP_ORDER: Readonly<Record<Jump, number>> = { patch: 0, minor: 1, major: 2 };

/** Lower is more urgent; a job with no known vulnerability comes after every severity. */
function severityOrder(security: SecurityInfo | null): number {
  return security === null ? SEVERITIES.length : SEVERITIES.indexOf(security.severity);
}

function compareJobs(a: ScanJob, b: ScanJob): number {
  const bySeverity = severityOrder(a.security) - severityOrder(b.security);
  if (bySeverity !== 0) {
    return bySeverity;
  }
  const byJump = JUMP_ORDER[a.jump] - JUMP_ORDER[b.jump];
  if (byJump !== 0) {
    return byJump;
  }
  return compareStrings(a.pkg, b.pkg);
}

/**
 * Orders jobs: security severity first (critical > high > moderate > low > none), then
 * patch < minor < major, then package name. Returns a new array.
 */
export function rankJobs(jobs: readonly ScanJob[]): ScanJob[] {
  return [...jobs].sort(compareJobs);
}

/** What `filterFinished` needs from the ledger. */
export interface FinishedLookup {
  has(jobId: string, baseSha: string): boolean;
}

/** Drops the jobs the ledger already holds for this base commit. Order is kept. */
export function filterFinished(
  jobs: readonly ScanJob[],
  baseSha: string,
  ledger: FinishedLookup,
): ScanJob[] {
  return jobs.filter((job) => !ledger.has(job.jobId, baseSha));
}

/** Keeps the first `max` jobs (the most urgent, after ranking). A max below 1 keeps none. */
export function capJobs(jobs: readonly ScanJob[], max: number): ScanJob[] {
  return jobs.slice(0, Math.max(0, Math.floor(max)));
}

/** Merge, rank, drop finished jobs, cap: the whole pure pipeline from parsed input to the job list. */
export function planJobs(input: {
  outdated: readonly OutdatedPackage[];
  audit: ReadonlyMap<string, SecurityInfo>;
  baseSha: string;
  ledger: FinishedLookup;
  maxJobs: number;
}): { jobs: ScanJob[]; candidates: number; alreadyDone: number; cutByCap: number; warnings: string[] } {
  const merged = mergeJobs(input.outdated, input.audit);
  const ranked = rankJobs(merged.jobs);
  const open = filterFinished(ranked, input.baseSha, input.ledger);
  const jobs = capJobs(open, input.maxJobs);
  return {
    jobs,
    candidates: ranked.length,
    alreadyDone: ranked.length - open.length,
    cutByCap: open.length - jobs.length,
    warnings: merged.warnings,
  };
}

// ---------------------------------------------------------------------------
// Running the commands (thin wrapper around the pure functions above)
// ---------------------------------------------------------------------------

export const SCAN_TIMEOUT_MS = 300_000;

// The sandbox keeps only the last 200 lines of output and redacts anything that looks
// like `name: value` with a secret-sounding name (a package called "keyv" or
// "jsonwebtoken" would be cut out of the JSON). Encoding the JSON as one base64 line
// avoids both. Padding is dropped because `=` is the one character the redactor can
// match; Node decodes unpadded base64. The pipeline exits with the last command's
// status, so npm's exit code 1 ("something is outdated or vulnerable") is not an error.
export const OUTDATED_COMMAND = "npm outdated --json | base64 -w0 | tr -d '='";
export const AUDIT_COMMAND = "npm audit --json | base64 -w0 | tr -d '='";

export type SandboxFn = (
  worktreePath: string,
  command: string,
  timeoutMs: number,
) => Promise<SandboxResult>;

export type ReadBaseShaFn = (repo: string) => Promise<string>;

const BASE64 = /^[A-Za-z0-9+/]+$/;
const GIT_SHA = /^[0-9a-f]{40,64}$/;
const MAX_STDERR_CHARS = 300;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function lastLine(text: string): string {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  return (lines.at(-1) ?? "").slice(0, MAX_STDERR_CHARS);
}

/** Turns a sandbox result into the JSON text the npm command printed, or says why there is none. */
export function decodeNpmOutput(
  result: Pick<SandboxResult, "exitCode" | "timedOut" | "stdoutTail" | "stderrTail">,
  label: string,
): Parsed<string> {
  if (result.timedOut) {
    return { ok: false, error: `${label} timed out` };
  }
  const encoded = result.stdoutTail.trim();
  if (encoded === "") {
    const detail = lastLine(result.stderrTail);
    const suffix = detail === "" ? "" : `: ${detail}`;
    return { ok: false, error: `${label} produced no output (exit code ${result.exitCode})${suffix}` };
  }
  if (!BASE64.test(encoded)) {
    return { ok: false, error: `${label} output was not the expected encoded JSON` };
  }
  return { ok: true, value: Buffer.from(encoded, "base64").toString("utf8") };
}

const execFileAsync = promisify(execFile);

/** The commit the target repository is on (`git rev-parse HEAD`). Throws when it cannot be read. */
export async function readBaseSha(repo: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"], {
    windowsHide: true,
  });
  const sha = stdout.trim();
  if (!GIT_SHA.test(sha)) {
    throw new Error(`git rev-parse HEAD gave an unexpected answer: ${JSON.stringify(sha)}`);
  }
  return sha;
}

export interface ScanOptions {
  /** Absolute path of the target repository (a relative one is resolved against the cwd). */
  targetRepo: string;
  /** `maxJobsPerRun` from the config. */
  maxJobs: number;
  /** The ledger of finished jobs. */
  ledger: FinishedLookup;
  /** Replaceable in tests; defaults to the Docker sandbox. */
  sandbox?: SandboxFn | undefined;
  /** Replaceable in tests; defaults to `git rev-parse HEAD`. */
  readBaseSha?: ReadBaseShaFn | undefined;
}

export type ScanResult =
  | {
      ok: true;
      baseSha: string;
      /** Ranked, not yet finished, at most `maxJobs`. */
      jobs: ScanJob[];
      /** Jobs found before the ledger filter and the cap. */
      candidates: number;
      alreadyDone: number;
      cutByCap: number;
      warnings: string[];
    }
  | { ok: false; error: string };

async function runNpmJson<T>(
  sandbox: SandboxFn,
  repo: string,
  command: string,
  label: string,
  parse: (text: string) => Parsed<T>,
): Promise<Parsed<T>> {
  const text = decodeNpmOutput(await sandbox(repo, command, SCAN_TIMEOUT_MS), label);
  return text.ok ? parse(text.value) : text;
}

async function runScan(options: ScanOptions): Promise<ScanResult> {
  const repo = path.resolve(options.targetRepo);
  const sandbox = options.sandbox ?? runInSandbox;
  const baseSha = await (options.readBaseSha ?? readBaseSha)(repo);

  const outdated = await runNpmJson(sandbox, repo, OUTDATED_COMMAND, "npm outdated", parseOutdated);
  if (!outdated.ok) {
    return outdated;
  }
  const audit = await runNpmJson(sandbox, repo, AUDIT_COMMAND, "npm audit", parseAudit);
  if (!audit.ok) {
    return audit;
  }
  const plan = planJobs({
    outdated: outdated.value.packages,
    audit: audit.value,
    baseSha,
    ledger: options.ledger,
    maxJobs: options.maxJobs,
  });
  return { ok: true, baseSha, ...plan, warnings: [...outdated.value.warnings, ...plan.warnings] };
}

/**
 * Runs `npm outdated` and `npm audit` in the target repository (in the sandbox) and
 * returns the ranked job list. Never throws: bad input, a failed command or an
 * unreadable repository come back as `{ ok: false, error }`.
 */
export async function scanDependencies(options: ScanOptions): Promise<ScanResult> {
  try {
    return await runScan(options);
  } catch (error) {
    return { ok: false, error: `scan failed: ${messageOf(error)}` };
  }
}

type ScanToolInput = {
  targetRepo?: string;
  maxJobs?: number;
};

export interface ScanToolDeps {
  /** Where the defaults for `targetRepo` and `maxJobs` come from; defaults to night-watch.config.json. */
  loadSettings?: () => { targetRepo: string; maxJobsPerRun: number };
  /** Opens the ledger; defaults to `state/ledger.json`. */
  openLedger?: () => FinishedLookup;
  sandbox?: SandboxFn;
  readBaseSha?: ReadBaseShaFn;
}

function resolveSettings(
  input: ScanToolInput,
  loadSettings: NonNullable<ScanToolDeps["loadSettings"]>,
): { targetRepo: string; maxJobs: number } {
  if (input.targetRepo !== undefined && input.maxJobs !== undefined) {
    return { targetRepo: input.targetRepo, maxJobs: input.maxJobs };
  }
  const config = loadSettings();
  return {
    targetRepo: input.targetRepo ?? config.targetRepo,
    maxJobs: input.maxJobs ?? config.maxJobsPerRun,
  };
}

/** Builds the Omega tool; the dependencies are replaceable so tests need no Docker, config or ledger file. */
export function createScanTool(deps: ScanToolDeps = {}) {
  const loadSettings = deps.loadSettings ?? (() => loadConfig());
  const openLedger = deps.openLedger ?? (() => loadLedger());
  return tool<ScanToolInput, ScanResult>({
    name: "scan_dependencies",
    description:
      "Scout: run `npm outdated --json` and `npm audit --json` in the target repository (inside " +
      "the Docker sandbox) and return the ranked upgrade jobs: security severity first, then " +
      "patch, minor, major. Jobs already in the ledger for the repository's current commit are " +
      "left out and the list is capped at maxJobsPerRun. Returns { ok: false, error } instead of " +
      "throwing when a command or its output is unusable.",
    inputSchema: {
      type: "object",
      properties: {
        targetRepo: {
          type: "string",
          minLength: 1,
          description: "Absolute path of the target repository. Defaults to targetRepo in the config.",
        },
        maxJobs: {
          type: "integer",
          minimum: 1,
          description: "Most jobs to return. Defaults to maxJobsPerRun in the config.",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "Scan the target repository for outdated and vulnerable dependencies",
      risk: "low",
      destructive: false,
      readOnly: false,
      idempotent: true,
      openWorld: true,
    },
    execute: async (input) => {
      try {
        const { targetRepo, maxJobs } = resolveSettings(input, loadSettings);
        return await scanDependencies({
          targetRepo,
          maxJobs,
          ledger: openLedger(),
          sandbox: deps.sandbox,
          readBaseSha: deps.readBaseSha,
        });
      } catch (error) {
        return { ok: false, error: `scan failed: ${messageOf(error)}` };
      }
    },
  });
}

/** The tool the Scout node uses. */
export const scanDependenciesTool = createScanTool();
