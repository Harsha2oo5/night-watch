// Scout: finds outdated and vulnerable dependencies of the target repository and turns
// them into a ranked list of upgrade jobs. Everything that interprets data is a small
// pure function (parse, merge, rank, filter) so it is tested without Docker; only the
// thin wrapper at the bottom runs commands.
import type { Jump } from "./semver.js";

export const SEVERITIES = ["critical", "high", "moderate", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface SecurityInfo {
  severity: Severity;
  /** Advisory ids (GHSA-...) behind the severity, sorted. May be empty. */
  advisoryIds: string[];
}

export interface ScanJob {
  /** `<pkg>@<toVersion>`, the key used by the ledger. */
  jobId: string;
  pkg: string;
  fromVersion: string;
  toVersion: string;
  jump: Jump;
  security: SecurityInfo | null;
}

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
      result.set(name, { severity, advisoryIds: [...new Set(ids)].sort() });
    }
  }
  return { ok: true, value: result };
}
