// Upgrader helper: fetches the release notes between two versions of an npm package.
// Everything that interprets data (repository URL parsing, release filtering, trimming
// and prioritising) is a small pure function; only the thin fetch layer at the bottom
// touches the network. A missing changelog must never fail a job, so nothing here throws.
import { tool } from "@future-agi/omega-core";
import { redact } from "../core/redact.js";
import { compareParsed, parseVersion, type ParsedVersion } from "./semver.js";

/** Most characters of release notes returned; this keeps the model prompt small. */
export const MAX_NOTES_CHARS = 4_000;

/** Words that mark a line as important when the notes have to be cut. Lower case. */
export const BREAKING_KEYWORDS = ["breaking", "removed", "deprecated", "migration"] as const;

export type GithubRepo = { owner: string; repo: string };

// `owner/repo`, optionally followed by `.git`, a `#ref` or a `/tree/...` style suffix.
const OWNER_REPO = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:[#/?].*)?$/;

// The forms npm accepts for a GitHub repository, reduced to the `owner/repo...` part.
const GITHUB_PREFIXES: readonly RegExp[] = [
  /^(?:git\+)?(?:https?|git|ssh):\/\/(?:[^@/]+@)?(?:www\.)?github\.com\//i,
  /^git@github\.com:/i,
  /^github:/i,
];

/**
 * Reads the GitHub owner and repo from the `repository` value of npm metadata: a URL
 * (`git+https://github.com/o/r.git`, `git://`, `ssh://git@`, `git@github.com:o/r`), the
 * `github:o/r` shorthand, or bare `o/r`. Returns undefined for anything else, such as
 * GitLab, Bitbucket or `gist:` shorthands.
 */
export function parseRepoUrl(raw: string): GithubRepo | undefined {
  const text = raw.trim();
  const prefix = GITHUB_PREFIXES.find((pattern) => pattern.test(text));
  const rest = prefix === undefined ? text : text.replace(prefix, "");
  // Without a GitHub prefix only the bare `owner/repo` shorthand is accepted, so a URL
  // for another host (which contains "://" or ":") is not mistaken for one.
  if (prefix === undefined && /[:@]/.test(text)) {
    return undefined;
  }
  const match = OWNER_REPO.exec(rest);
  const [owner, repo] = [match?.[1], match?.[2]];
  // A repo made only of dots (`.`, `..`) would change the API path when put in a URL.
  if (owner === undefined || repo === undefined || /^\.+$/.test(repo)) {
    return undefined;
  }
  return { owner, repo };
}

/** npm's `repository` is a string or an object with a `url`; returns that value or undefined. */
export function repositoryField(metadata: unknown): string | undefined {
  if (typeof metadata !== "object" || metadata === null) {
    return undefined;
  }
  const repository = (metadata as { repository?: unknown }).repository;
  if (typeof repository === "string") {
    return repository;
  }
  if (typeof repository === "object" && repository !== null) {
    const url = (repository as { url?: unknown }).url;
    return typeof url === "string" ? url : undefined;
  }
  return undefined;
}

/** The parts of a GitHub release this tool uses. */
export type Release = {
  tag: string;
  name: string;
  body: string;
  draft: boolean;
};

/** Keeps the well-formed entries of a GitHub `releases` answer; anything else is dropped. */
export function parseReleases(raw: unknown): Release[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const releases: Release[] = [];
  for (const entry of raw as unknown[]) {
    const item = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    if (typeof item.tag_name === "string" && item.tag_name !== "") {
      releases.push({
        tag: item.tag_name,
        name: typeof item.name === "string" ? item.name : "",
        body: typeof item.body === "string" ? item.body : "",
        draft: item.draft === true,
      });
    }
  }
  return releases;
}

/**
 * The version a release tag stands for: `v1.2.3`, `1.2.3`, `release-1.2.3`, or a
 * monorepo tag `pkg@1.2.3` (only when it names `pkg`). Undefined for any other tag.
 */
export function tagVersion(tag: string, pkg: string): ParsedVersion | undefined {
  const at = tag.lastIndexOf("@");
  if (at > 0 && tag.slice(0, at) !== pkg) {
    return undefined;
  }
  const candidate = (at > 0 ? tag.slice(at + 1) : tag).replace(/^\D+/, "");
  return parseVersion(candidate);
}

/**
 * Keeps the releases strictly after `from` and up to and including `to`, oldest first.
 * Drafts and tags that are not versions of `pkg` are dropped.
 */
export function filterReleases(releases: readonly Release[], pkg: string, from: string, to: string): Release[] {
  const start = parseVersion(from);
  const end = parseVersion(to);
  if (start === undefined || end === undefined) {
    return [];
  }
  const inRange: { release: Release; version: ParsedVersion }[] = [];
  for (const release of releases) {
    const version = release.draft ? undefined : tagVersion(release.tag, pkg);
    if (version !== undefined && compareParsed(version, start) > 0 && compareParsed(version, end) <= 0) {
      inRange.push({ release, version });
    }
  }
  inRange.sort((a, b) => compareParsed(a.version, b.version));
  return inRange.map((item) => item.release);
}

/** Joins releases into one text: a `## tag` heading per release, then its body. */
export function formatReleases(releases: readonly Release[]): string {
  return releases
    .map((release) => {
      const title = release.name !== "" && release.name !== release.tag ? ` ${release.name}` : "";
      return `## ${release.tag}${title}\n${release.body.replaceAll("\r\n", "\n").trim()}`.trimEnd();
    })
    .join("\n\n");
}

/** The distinct keywords of BREAKING_KEYWORDS found in `text`, case-insensitive, in list order. */
export function findBreakingFlags(text: string): string[] {
  const lower = text.toLowerCase();
  return BREAKING_KEYWORDS.filter((keyword) => lower.includes(keyword));
}

function hasKeyword(line: string): boolean {
  return findBreakingFlags(line).length > 0;
}

/**
 * Cuts `text` to at most `limit` characters. Text that fits is returned unchanged.
 * Otherwise lines that mention a breaking keyword are kept first, then the other lines
 * from the top, and the kept lines stay in their original order.
 */
export function trimNotes(text: string, limit: number = MAX_NOTES_CHARS): string {
  if (text.length <= limit) {
    return text;
  }
  const lines = text.split("\n");
  const kept = new Set<number>();
  let used = 0;
  for (const wantKeyword of [true, false]) {
    lines.forEach((line, index) => {
      // A kept line costs its length plus the newline that joins it to the next one.
      if (hasKeyword(line) === wantKeyword && used + line.length + 1 <= limit) {
        kept.add(index);
        used += line.length + 1;
      }
    });
  }
  const trimmed = lines.filter((_, index) => kept.has(index)).join("\n");
  // A first line longer than the limit keeps nothing; cut it instead of returning nothing.
  return trimmed === "" ? text.slice(0, limit) : trimmed;
}

// ---------------------------------------------------------------------------
// Fetching (thin layer around the pure functions above)
// ---------------------------------------------------------------------------

export const NPM_REGISTRY = "https://registry.npmjs.org";
export const GITHUB_API = "https://api.github.com";
export const FETCH_TIMEOUT_MS = 15_000;
export const RELEASES_PER_PAGE = 100;
/** Pages of releases read at most (newest first), so a huge history cannot stall a job. */
export const MAX_RELEASE_PAGES = 3;

export type FetchFn = typeof fetch;

/** What the tool returns. Plain JSON, and never an error: "unavailable" says why instead. */
export type ChangelogResult =
  | { notes: string; breakingFlags: string[]; source: "github-releases" }
  | { notes: ""; breakingFlags: []; source: "unavailable"; reason: string };

export interface ChangelogOptions {
  /** Replaceable in tests; defaults to the global fetch. */
  fetch?: FetchFn | undefined;
  /** Per request; defaults to FETCH_TIMEOUT_MS. */
  timeoutMs?: number | undefined;
  /** Optional token for the GitHub API; defaults to the GITHUB_TOKEN environment variable. */
  githubToken?: string | undefined;
}

type Fetched = { ok: true; value: unknown } | { ok: false; reason: string };

type Requester = (url: string, what: string, headers: Record<string, string>) => Promise<Fetched>;

function unavailable(reason: string): ChangelogResult {
  return { notes: "", breakingFlags: [], source: "unavailable", reason: redact(reason) };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeStatus(status: number, what: string): string {
  if (status === 404) {
    return `${what} not found (404)`;
  }
  if (status === 429 || status === 403) {
    return `${what} rate limited or forbidden (${status})`;
  }
  return `${what} answered HTTP ${status}`;
}

function makeRequester(fetchFn: FetchFn, timeoutMs: number): Requester {
  return async (url, what, headers) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(url, { headers, signal: controller.signal });
      if (!response.ok) {
        return { ok: false, reason: describeStatus(response.status, what) };
      }
      return { ok: true, value: (await response.json()) as unknown };
    } catch (error) {
      const reason = controller.signal.aborted
        ? `${what} timed out after ${timeoutMs} ms`
        : `${what} request failed: ${messageOf(error)}`;
      return { ok: false, reason };
    } finally {
      clearTimeout(timer);
    }
  };
}

function githubHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "night-watch",
  };
  // The token is optional and only ever sent to the GitHub API.
  if (token !== undefined && token.trim() !== "") {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

/** Reads release pages, newest first. A failure after the first page keeps what was read. */
async function fetchReleases(
  request: Requester,
  { owner, repo }: GithubRepo,
  headers: Record<string, string>,
): Promise<{ ok: true; releases: Release[] } | { ok: false; reason: string }> {
  const releases: Release[] = [];
  for (let page = 1; page <= MAX_RELEASE_PAGES; page += 1) {
    const url = `${GITHUB_API}/repos/${owner}/${repo}/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`;
    const result = await request(url, "GitHub releases", headers);
    if (!result.ok) {
      return page === 1 ? result : { ok: true, releases };
    }
    const batch = parseReleases(result.value);
    releases.push(...batch);
    if (batch.length < RELEASES_PER_PAGE) {
      break;
    }
  }
  return { ok: true, releases };
}

const NPM_PACKAGE_NAME = /^(?:@[a-z0-9~._-]+\/)?[a-z0-9~._-]+$/i;

function checkInput(pkg: string, from: string, to: string): string | undefined {
  const start = parseVersion(from);
  const end = parseVersion(to);
  if (!NPM_PACKAGE_NAME.test(pkg)) {
    return `"${pkg}" is not a valid npm package name`;
  }
  if (start === undefined || end === undefined) {
    return `versions must look like 1.2.3, got "${from}" and "${to}"`;
  }
  return compareParsed(end, start) > 0 ? undefined : `"${to}" is not newer than "${from}"`;
}

async function runFetch(
  pkg: string,
  from: string,
  to: string,
  options: ChangelogOptions,
): Promise<ChangelogResult> {
  const invalid = checkInput(pkg, from, to);
  if (invalid !== undefined) {
    return unavailable(`invalid input: ${invalid}`);
  }
  const request = makeRequester(options.fetch ?? fetch, options.timeoutMs ?? FETCH_TIMEOUT_MS);

  const metadata = await request(`${NPM_REGISTRY}/${pkg.replace("/", "%2F")}`, "npm registry", {
    Accept: "application/json",
  });
  if (!metadata.ok) {
    return unavailable(metadata.reason);
  }
  const url = repositoryField(metadata.value);
  const repo = url === undefined ? undefined : parseRepoUrl(url);
  if (repo === undefined) {
    return unavailable(`npm metadata of ${pkg} has no GitHub repository`);
  }

  const token = options.githubToken ?? process.env.GITHUB_TOKEN;
  const releases = await fetchReleases(request, repo, githubHeaders(token));
  if (!releases.ok) {
    return unavailable(releases.reason);
  }
  const wanted = filterReleases(releases.releases, pkg, from, to);
  if (wanted.length === 0) {
    return unavailable(`no GitHub releases of ${repo.owner}/${repo.repo} between ${from} and ${to}`);
  }
  // Flags come from the full text, so cutting the notes never hides a breaking change.
  const text = formatReleases(wanted);
  return { notes: trimNotes(text), breakingFlags: findBreakingFlags(text), source: "github-releases" };
}

/**
 * Gets the release notes of `pkg` after `from` up to and including `to`: the repository
 * comes from npm's metadata, the notes from that repository's GitHub releases. Never
 * throws: any failure comes back as `source: "unavailable"` with a reason.
 */
export async function fetchChangelog(
  pkg: string,
  from: string,
  to: string,
  options: ChangelogOptions = {},
): Promise<ChangelogResult> {
  try {
    return await runFetch(pkg, from, to, options);
  } catch (error) {
    return unavailable(`changelog lookup failed: ${messageOf(error)}`);
  }
}

type ChangelogToolInput = { pkg: string; from: string; to: string };

/** Builds the Omega tool; the fetch function is replaceable so tests need no network. */
export function createChangelogTool(deps: ChangelogOptions = {}) {
  return tool<ChangelogToolInput, ChangelogResult>({
    name: "fetch_changelog",
    description:
      "Get the release notes of an npm package between two versions: the repository comes from " +
      "the npm registry metadata, the notes from its GitHub releases (strictly after `from`, up " +
      "to and including `to`). Returns at most 4,000 characters, with lines that mention " +
      "breaking changes, removals, deprecations or migrations kept first, and breakingFlags " +
      "listing the keywords found. When there is no changelog it returns source \"unavailable\" " +
      "with a reason instead of failing.",
    inputSchema: {
      type: "object",
      properties: {
        pkg: { type: "string", minLength: 1, description: "npm package name, for example `express`." },
        from: { type: "string", minLength: 1, description: "Installed version, for example `4.21.2`. Excluded." },
        to: { type: "string", minLength: 1, description: "Target version, for example `5.1.0`. Included." },
      },
      required: ["pkg", "from", "to"],
      additionalProperties: false,
    },
    annotations: {
      title: "Fetch the release notes between two package versions",
      risk: "low",
      destructive: false,
      readOnly: true,
      idempotent: true,
      openWorld: true,
    },
    execute: async ({ pkg, from, to }) => fetchChangelog(pkg, from, to, deps),
  });
}

/** The tool the Upgrader node uses. */
export const fetchChangelogTool = createChangelogTool();
