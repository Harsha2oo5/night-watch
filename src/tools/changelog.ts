// Upgrader helper: fetches the release notes between two versions of an npm package.
// Everything that interprets data (repository URL parsing, release filtering, trimming
// and prioritising) is a small pure function; only the thin fetch layer at the bottom
// touches the network. A missing changelog must never fail a job, so nothing here throws.
import { parseVersion, compareParsed, type ParsedVersion } from "./semver.js";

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
