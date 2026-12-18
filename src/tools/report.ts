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
};

export type RunSummary = {
  jobsDone: number;
  unfinished: number;
  skipped: number;
  durationMs: number;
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
  const value = (text ?? "")
    .split(/[\r\n]+/)
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join(" ");
  return value === "" ? "-" : value.replaceAll("|", "\\|");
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
function memoryEntries(notes: MemoryNotes): string[] {
  const addedIds = new Set(notes.added.map((fact) => fact.id));
  return [
    ...notes.added.map((fact) => `- ${cell(fact.text)} (new)`),
    ...notes.used.filter((fact) => !addedIds.has(fact.id)).map((fact) => `- ${cell(fact.text)} (used)`),
  ];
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
