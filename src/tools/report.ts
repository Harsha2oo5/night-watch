// Report tool: writes the morning report as Markdown to reports/<date>-<run-id>.md.
// The file is written atomically and everything in it is redacted, so a crash never leaves
// a half-written report and a secret in a reason or log line never reaches the disk.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { tool } from "@future-agi/omega-core";
import { writeFileAtomic } from "../core/ledger.js";
import type { MemoryNotes } from "../core/memory.js";
import { redact } from "../core/redact.js";

export const DEFAULT_REPORTS_DIR = "reports";

export const REPORT_VERDICTS = ["safe", "review", "broken", "skipped"] as const;
export type ReportVerdict = (typeof REPORT_VERDICTS)[number];

export type ReportJob = {
  package: string;
  from: string;
  to: string;
  verdict: ReportVerdict;
  reason: string;
  /** Branch holding the upgrade; empty or missing when none was made (a skipped job). */
  branch?: string;
  /** True for a passing security fix: it is listed first in its section. */
  securityFix?: boolean;
  /** How long the tests took, in milliseconds. */
  testMs?: number;
  /** The changelog text; the morning report quotes its breaking, removed, deprecated or migration lines. */
  changelog?: string;
  /** Risk the reviewer gave a job that needs review, for example `medium`. */
  risk?: string;
  /** The failing test or step of a broken job. Taken from the reason when absent. */
  failedStep?: string;
  /** Likely cause of a broken job, in plain words. Guessed from the reason when absent. */
  cause?: string;
  /** Suggested next step for a broken job. Guessed from the reason when absent. */
  nextStep?: string;
};

export type RunSummary = {
  jobsDone: number;
  /** Jobs left for the next night. */
  unfinished: number;
  skipped: number;
  durationMs: number;
  /** Times an unfinished run was picked up again. */
  resumes?: number;
  modelCalls?: number;
  /** Flaky tests seen; counted from the team's memory when absent. */
  flakyTests?: number;
};

export type ReportInput = {
  runId: string;
  /** `YYYY-MM-DD`; defaults to today. */
  date?: string;
  jobs: ReportJob[];
  summary: RunSummary;
};

export type ReportResult = {
  path: string;
  bytes: number;
  counts: Record<ReportVerdict, number>;
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const UNSAFE_CHARS = /[^A-Za-z0-9._-]+/g;
const MAX_RUN_ID_LENGTH = 64;

/** Strips leading and trailing characters from `chars` in one linear pass. */
function trimEdgeChars(text: string, chars: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && chars.includes(text.charAt(start))) {
    start += 1;
  }
  while (end > start && chars.includes(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(start, end);
}

/** Turns a run id into one safe file name segment. */
export function safeRunId(runId: string): string {
  const cleaned = trimEdgeChars(runId.replaceAll(UNSAFE_CHARS, "-"), "-.");
  if (cleaned === "") {
    throw new Error(`Invalid run id ${JSON.stringify(runId)}: it needs letters or digits`);
  }
  return cleaned.slice(0, MAX_RUN_ID_LENGTH);
}

export function reportFileName(runId: string, date: string): string {
  if (!DATE_PATTERN.test(date)) {
    throw new Error(`Invalid report date ${JSON.stringify(date)}: expected YYYY-MM-DD`);
  }
  return `${date}-${safeRunId(runId)}.md`;
}

/** `95000` → `1m 35s`; `7_380_000` → `2h 3m`. */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/** Keeps a value on one table row: no line breaks, and `|` escaped. */
function cell(text: string | undefined): string {
  const value = oneLine(text);
  return value === "" ? "-" : value.replaceAll("|", "\\|");
}

/** Joins the lines of `text` into one trimmed line. */
function oneLine(text: string | undefined): string {
  return (text ?? "")
    .split(/[\r\n]+/)
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join(" ");
}

function compareJobs(a: ReportJob, b: ReportJob): number {
  const security = Number(b.securityFix === true) - Number(a.securityFix === true);
  return security === 0 ? a.package.localeCompare(b.package) : security;
}

function jobsWith(jobs: readonly ReportJob[], verdict: ReportVerdict): ReportJob[] {
  return jobs.filter((job) => job.verdict === verdict).sort(compareJobs);
}

function countJobs(jobs: readonly ReportJob[]): Record<ReportVerdict, number> {
  return {
    safe: jobsWith(jobs, "safe").length,
    review: jobsWith(jobs, "review").length,
    broken: jobsWith(jobs, "broken").length,
    skipped: jobsWith(jobs, "skipped").length,
  };
}

function tableRow(job: ReportJob): string {
  const cells = [
    cell(job.package),
    `${cell(job.from)} → ${cell(job.to)}`,
    job.securityFix === true ? `${job.verdict} (security fix)` : job.verdict,
    cell(job.reason),
    cell(job.branch),
  ];
  return `| ${cells.join(" | ")} |`;
}

function summaryTable(jobs: readonly ReportJob[]): string[] {
  if (jobs.length === 0) {
    return ["No upgrade jobs ran in this run."];
  }
  const ordered = REPORT_VERDICTS.flatMap((verdict) => jobsWith(jobs, verdict));
  return [
    "| Package | From → to | Verdict | Reason | Branch |",
    "|---|---|---|---|---|",
    ...ordered.map(tableRow),
  ];
}

const SECTION_TITLES: Record<ReportVerdict, { title: string; hint: string }> = {
  safe: { title: "Safe to merge", hint: "Tests pass and nothing risky was found." },
  review: { title: "Needs review", hint: "Tests pass, but a person should read these first." },
  broken: { title: "Broken", hint: "Tests fail on both runs; do not merge." },
  skipped: { title: "Skipped", hint: "No upgrade was made for these." },
};

function sectionLines(jobs: readonly ReportJob[], verdict: ReportVerdict): string[] {
  const { title, hint } = SECTION_TITLES[verdict];
  const matching = jobsWith(jobs, verdict);
  const lines = ["", `## ${title} (${matching.length})`, "", hint, ""];
  if (matching.length === 0) {
    return [...lines, "None."];
  }
  return [
    ...lines,
    ...matching.map((job) => {
      const branch = job.branch === undefined || job.branch === "" ? "" : ` Branch: \`${cell(job.branch)}\`.`;
      const security = job.securityFix === true ? " **Security fix.**" : "";
      return `- **${cell(job.package)}** ${cell(job.from)} → ${cell(job.to)}:${security} ${cell(job.reason)}${branch}`;
    }),
  ];
}

function runSummaryLines(summary: RunSummary): string[] {
  return [
    "",
    "## Run summary",
    "",
    `- Jobs done: ${summary.jobsDone}`,
    `- Unfinished: ${summary.unfinished}`,
    `- Skipped: ${summary.skipped}`,
    `- Duration: ${formatDuration(summary.durationMs)}`,
  ];
}

/** Most memories listed in the report; the rest are counted. */
export const MAX_REPORTED_MEMORIES = 10;

/** The remembered facts of the run, added ones first; a fact that was added and used is listed once, as added. */
function memoryEntries(notes: MemoryNotes, maxChars = Number.POSITIVE_INFINITY): string[] {
  const addedIds = new Set(notes.added.map((fact) => fact.id));
  const text = (value: string): string => shortCell(value, maxChars);
  return [
    ...notes.added.map((fact) => `- ${text(fact.text)} (new)`),
    ...notes.used.filter((fact) => !addedIds.has(fact.id)).map((fact) => `- ${text(fact.text)} (used)`),
  ];
}

/** Like `cell`, but cut to `max` characters with an ellipsis. */
function shortCell(text: string | undefined, max: number): string {
  const value = truncate(oneLine(text), max);
  return value === "" ? "-" : value.replaceAll("|", "\\|");
}

/** Cuts `text` to at most `max` characters, ending in an ellipsis; never splits a surrogate pair. */
function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  let end = Math.max(0, max - 1);
  const last = text.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end).trimEnd()}…`;
}

function memorySection(notes: MemoryNotes): string[] {
  const entries = memoryEntries(notes);
  const heading = ["", "## What the team remembered", ""];
  if (entries.length === 0) {
    return [...heading, "Nothing new was remembered or used."];
  }
  const more = entries.length - MAX_REPORTED_MEMORIES;
  return [
    ...heading,
    "Notes the team keeps across nights. They are hints, not facts.",
    "",
    ...entries.slice(0, MAX_REPORTED_MEMORIES),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ];
}

/** The report text, not yet redacted. Pure: the same input always gives the same text. */
export function renderReport(input: ReportInput, date: string, memories?: MemoryNotes): string {
  const lines = [
    `# Night Watch morning report, ${date}`,
    "",
    `Run: \`${safeRunId(input.runId)}\``,
    "",
    "## Summary",
    "",
    ...summaryTable(input.jobs),
    ...sectionLines(input.jobs, "safe"),
    ...sectionLines(input.jobs, "review"),
    ...sectionLines(input.jobs, "broken"),
  ];
  if (jobsWith(input.jobs, "skipped").length > 0) {
    lines.push(...sectionLines(input.jobs, "skipped"));
  }
  if (memories !== undefined) {
    lines.push(...memorySection(memories));
  }
  lines.push(...runSummaryLines(input.summary), "");
  return lines.join("\n");
}

export interface ReportOptions {
  /** Folder for the reports; defaults to `reports`. */
  reportsDir?: string;
  /** Clock for the default date, replaceable in tests. */
  now?: () => Date;
  /** What the team added to its memory and used; adds a "What the team remembered" section. Left out when absent. */
  memories?: () => MemoryNotes;
}

/**
 * Writes the report for one run. Re-running it for the same run and date overwrites the
 * same file, so the call is idempotent. Never writes outside `reportsDir`.
 */
export function writeReport(input: ReportInput, options: ReportOptions = {}): ReportResult {
  const { reportsDir = DEFAULT_REPORTS_DIR, now = () => new Date(), memories } = options;
  const date = input.date ?? now().toISOString().slice(0, 10);
  const file = path.resolve(reportsDir, reportFileName(input.runId, date));
  const text = redact(renderReport(input, date, memories?.()));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, text);
  return { path: file, bytes: Buffer.byteLength(text, "utf8"), counts: countJobs(input.jobs) };
}

// ---------------------------------------------------------------------------------------------
// The morning report: one file per shift, written to reports/morning-<date>-<shift id>.md.
// ---------------------------------------------------------------------------------------------

/** Longest text of each kind in a table cell or list line. */
const LIMIT = { name: 32, branch: 40, why: 60, change: 70, step: 50, cause: 60, memory: 120 } as const;

/** The shift id is part of the name, so a second shift on the same day never replaces the first one's report. */
export function morningFileName(date: string, shiftId: string): string {
  if (!DATE_PATTERN.test(date)) {
    throw new Error(`Invalid report date ${JSON.stringify(date)}: expected YYYY-MM-DD`);
  }
  return `morning-${date}-${safeRunId(shiftId)}.md`;
}

/** `8 upgrades safe to merge · 3 need review · 2 broken`, with the real counts. */
export function morningHeadline(counts: Record<ReportVerdict, number>): string {
  const parts = [
    `${counts.safe} ${counts.safe === 1 ? "upgrade" : "upgrades"} safe to merge`,
    `${counts.review} ${counts.review === 1 ? "needs" : "need"} review`,
    `${counts.broken} broken`,
  ];
  if (counts.skipped > 0) {
    parts.push(`${counts.skipped} skipped`);
  }
  return parts.join(" · ");
}

function nameCell(job: ReportJob): string {
  const name = shortCell(job.package, LIMIT.name);
  return job.securityFix === true ? `**${name}** (security fix)` : name;
}

function versionCell(job: ReportJob): string {
  return `${shortCell(job.from, 16)} → ${shortCell(job.to, 16)}`;
}

function rowOf(cells: readonly string[]): string {
  return `| ${cells.join(" | ")} |`;
}

/** A heading and a table, or the heading and a one-line note when there are no rows. */
function tableSection(title: string, note: string, header: readonly string[], rows: readonly string[]): string[] {
  const lines = ["", `## ${title}`, ""];
  if (rows.length === 0) {
    return [...lines, note];
  }
  return [...lines, rowOf(header), rowOf(header.map(() => "---")), ...rows];
}

function mergeRow(job: ReportJob): string {
  const tests = job.testMs === undefined ? "-" : formatDuration(job.testMs);
  return rowOf([nameCell(job), versionCell(job), shortCell(job.branch, LIMIT.branch), tests, shortCell(job.reason, LIMIT.why)]);
}

function mergeSection(jobs: readonly ReportJob[]): string[] {
  return tableSection(
    "Merge these now",
    "Nothing is safe to merge tonight.",
    ["Package", "From → to", "Branch", "Tests", "Why it is safe"],
    jobsWith(jobs, "safe").map(mergeRow),
  );
}

const CHANGE_WORDS = /breaking|removed|deprecat|migrat/i;
const BULLET_PREFIX = /^[\s>*#-]+/;

/** The first breaking, removed, deprecated or migration line of a changelog, or undefined. */
function changelogLine(changelog: string | undefined): string | undefined {
  const line = (changelog ?? "").split(/\r?\n/).find((text) => CHANGE_WORDS.test(text));
  return line === undefined ? undefined : line.replace(BULLET_PREFIX, "").replaceAll("**", "");
}

function reviewRow(job: ReportJob): string {
  const change = changelogLine(job.changelog) ?? job.reason;
  return rowOf([nameCell(job), shortCell(change, LIMIT.change), shortCell(job.risk, 12)]);
}

function reviewSection(jobs: readonly ReportJob[]): string[] {
  return tableSection(
    "Look at these",
    "Nothing needs a second look.",
    ["Package", "What changed", "Risk"],
    jobsWith(jobs, "review").map(reviewRow),
  );
}

const BROKEN_HINTS: readonly { pattern: RegExp; cause: string; next: string }[] = [
  { pattern: /peer/i, cause: "A package it works with needs a matching version.", next: "Upgrade the peer package in the same change." },
  { pattern: /flaky/i, cause: "The tests pass on some runs and fail on others.", next: "Fix or quarantine the flaky test, then retry." },
  { pattern: /timeout|timed out/i, cause: "A step ran out of time.", next: "Run it once more; if it repeats, raise the timeout." },
  { pattern: /install|resolve|eresolve/i, cause: "npm could not install the new version.", next: "Check the engines and peer ranges of the new version." },
  { pattern: /compile|tsc|type ?error|typescript/i, cause: "The new version changed its types or build output.", next: "Fix the code the error points to, then retry." },
];

const DEFAULT_HINT = {
  cause: "The upgrade changed behaviour the tests rely on.",
  next: "Read the first failing test and the changelog, then retry.",
} as const;

function brokenHint(job: ReportJob): { cause: string; next: string } {
  const found = BROKEN_HINTS.find((hint) => hint.pattern.test(job.reason));
  return found ?? { cause: DEFAULT_HINT.cause, next: DEFAULT_HINT.next };
}

function brokenRow(job: ReportJob): string {
  const hint = brokenHint(job);
  return rowOf([
    nameCell(job),
    shortCell(job.failedStep ?? job.reason, LIMIT.step),
    shortCell(job.cause ?? hint.cause, LIMIT.cause),
    shortCell(job.nextStep ?? hint.next, LIMIT.cause),
  ]);
}

function brokenSection(jobs: readonly ReportJob[]): string[] {
  return tableSection(
    "Broken",
    "Nothing broke tonight.",
    ["Package", "Failing test or step", "Likely cause", "Next step"],
    jobsWith(jobs, "broken").map(brokenRow),
  );
}

function rememberedSection(notes: MemoryNotes | undefined): string[] {
  const entries = notes === undefined ? [] : memoryEntries(notes, LIMIT.memory);
  const heading = ["", "## What the team remembered", ""];
  if (entries.length === 0) {
    return [...heading, "Nothing new was remembered or used."];
  }
  const more = entries.length - MAX_REPORTED_MEMORIES;
  return [...heading, ...entries.slice(0, MAX_REPORTED_MEMORIES), ...(more > 0 ? [`- and ${more} more`] : [])];
}

function flakyFactCount(notes: MemoryNotes | undefined): number {
  const facts = notes === undefined ? [] : [...notes.added, ...notes.used];
  return new Set(facts.filter((fact) => fact.kind === "flaky").map((fact) => fact.id)).size;
}

function countOrNote(count: number | undefined): string {
  return count === undefined ? "not tracked" : String(count);
}

function statsSection(summary: RunSummary, notes: MemoryNotes | undefined): string[] {
  return [
    "",
    "## Run stats",
    "",
    `- Shift length: ${formatDuration(summary.durationMs)}`,
    `- Jobs: ${summary.jobsDone} done, ${summary.skipped} skipped`,
    `- Resumes: ${countOrNote(summary.resumes)}`,
    `- Model calls: ${countOrNote(summary.modelCalls)}`,
    `- Flaky tests seen: ${summary.flakyTests ?? flakyFactCount(notes)}`,
    `- Unfinished jobs carried to the next night: ${summary.unfinished}`,
  ];
}

/** The morning report text, redacted. Pure: the same input always gives the same text. */
export function renderMorningReport(input: ReportInput, date: string, memories?: MemoryNotes): string {
  const lines = [
    `# Night Watch morning report, ${date}`,
    "",
    `**${morningHeadline(countJobs(input.jobs))}**`,
    "",
    `Shift \`${safeRunId(input.runId)}\``,
    ...mergeSection(input.jobs),
    ...reviewSection(input.jobs),
    ...brokenSection(input.jobs),
    ...rememberedSection(memories),
    ...statsSection(input.summary, memories),
    "",
  ];
  return redact(lines.join("\n"));
}

/**
 * Writes the report of one shift to `reports/morning-<date>-<shift id>.md`. Writing it again for
 * the same shift replaces its own file, so the call is idempotent; another shift (even on the same
 * date) has another file and is never overwritten. Never writes outside `reportsDir`.
 */
export function writeMorningReport(input: ReportInput, options: ReportOptions = {}): ReportResult {
  const { reportsDir = DEFAULT_REPORTS_DIR, now = () => new Date(), memories } = options;
  const date = input.date ?? now().toISOString().slice(0, 10);
  const file = path.resolve(reportsDir, morningFileName(date, input.runId));
  const text = renderMorningReport(input, date, memories?.());
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, text);
  return { path: file, bytes: Buffer.byteLength(text, "utf8"), counts: countJobs(input.jobs) };
}

/** Builds the Omega tool; the folder and clock are replaceable so tests use a temp dir. */
export function createReportTool(deps: ReportOptions = {}) {
  return tool<ReportInput, ReportResult>({
    name: "write_report",
    description:
      "Write the morning report for one run as Markdown to reports/<date>-<run-id>.md: a summary " +
      "table, sections for safe, review and broken upgrades, and a short run summary. Writing the " +
      "same run again overwrites the file. Returns { path, bytes, counts }.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1, description: "The run id; it becomes part of the file name." },
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Report date, YYYY-MM-DD. Defaults to today." },
        jobs: {
          type: "array",
          description: "One entry per upgrade job.",
          items: {
            type: "object",
            properties: {
              package: { type: "string", minLength: 1 },
              from: { type: "string", minLength: 1 },
              to: { type: "string", minLength: 1 },
              verdict: { type: "string", enum: [...REPORT_VERDICTS] },
              reason: { type: "string" },
              branch: { type: "string" },
              securityFix: { type: "boolean" },
              testMs: { type: "integer", minimum: 0 },
              changelog: { type: "string" },
              risk: { type: "string" },
              failedStep: { type: "string" },
              cause: { type: "string" },
              nextStep: { type: "string" },
            },
            required: ["package", "from", "to", "verdict", "reason"],
            additionalProperties: false,
          },
        },
        summary: {
          type: "object",
          properties: {
            jobsDone: { type: "integer", minimum: 0 },
            unfinished: { type: "integer", minimum: 0 },
            skipped: { type: "integer", minimum: 0 },
            durationMs: { type: "integer", minimum: 0 },
            resumes: { type: "integer", minimum: 0 },
            modelCalls: { type: "integer", minimum: 0 },
            flakyTests: { type: "integer", minimum: 0 },
          },
          required: ["jobsDone", "unfinished", "skipped", "durationMs"],
          additionalProperties: false,
        },
      },
      required: ["runId", "jobs", "summary"],
      additionalProperties: false,
    },
    annotations: {
      title: "Write the morning report",
      // It writes one file under reports/ and replaces only its own earlier version.
      risk: "low",
      destructive: false,
      readOnly: false,
      idempotent: true,
      openWorld: false,
    },
    execute: async (input) => writeReport(input, deps),
  });
}

/** The tool the Reporter node uses. */
export const writeReportTool = createReportTool();
