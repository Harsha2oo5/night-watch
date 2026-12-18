// Worktree tool: gives every upgrade job its own git worktree and branch of the target
// repository, so jobs never touch each other or the target's own checkout. Helpers for
// job ids, slugs and branch names come first; the git work follows.
import { createHash } from "node:crypto";

export const BRANCH_PREFIX = "night-watch/";
/** Longest slug kept as is; a longer one is cut and gets a hash, so paths stay short on Windows. */
export const MAX_SLUG_LENGTH = 80;

const HASH_LENGTH = 8;
const UNSAFE_CHARS = /[^A-Za-z0-9._-]+/g;
const DOT_RUNS = /\.{2,}/g;
const PACKAGE_NAME = /^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+$/;
const VERSION = /^[A-Za-z0-9.+_-]+$/;

export type ParsedJobId = {
  pkg: string;
  toVersion: string;
};

/** Splits `<pkg>@<toVersion>` (the scan's job id) at its last `@`; a scoped name keeps its leading `@`. */
export function parseJobId(jobId: string): ParsedJobId {
  const at = jobId.lastIndexOf("@");
  const pkg = at > 0 ? jobId.slice(0, at) : "";
  const toVersion = at > 0 ? jobId.slice(at + 1) : "";
  if (!PACKAGE_NAME.test(pkg) || !VERSION.test(toVersion)) {
    throw new Error(`Invalid job id ${JSON.stringify(jobId)}: expected "<package>@<version>", for example "@types/node@22.1.0"`);
  }
  return { pkg, toVersion };
}

function trimEdges(text: string, chars: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && chars.includes(text.charAt(start))) {
    start++;
  }
  while (end > start && chars.includes(text.charAt(end - 1))) {
    end--;
  }
  return text.slice(start, end);
}

/**
 * Turns text into one path segment that is also a valid git ref component: only letters,
 * digits, `.`, `_` and `-`; no `..`; no leading or trailing `.` or `-`; no `.lock` ending.
 */
function safeSegment(text: string): string {
  const cleaned = trimEdges(text.replaceAll(UNSAFE_CHARS, "-").replaceAll(DOT_RUNS, "."), "-.");
  return cleaned.endsWith(".lock") ? `${cleaned.slice(0, -".lock".length)}-lock` : cleaned;
}

/**
 * The folder and branch name of a job: `@types/node@22.1.0` becomes `types-node-22.1.0`.
 * Throws for an id that is not `<package>@<version>`.
 */
export function jobSlug(jobId: string): string {
  const { pkg, toVersion } = parseJobId(jobId);
  const slug = safeSegment(`${pkg}-${toVersion}`);
  if (slug.length <= MAX_SLUG_LENGTH) {
    return slug;
  }
  const hash = createHash("sha1").update(jobId).digest("hex").slice(0, HASH_LENGTH);
  const head = safeSegment(slug.slice(0, MAX_SLUG_LENGTH - HASH_LENGTH - 1));
  return `${head}-${hash}`;
}

/** `night-watch/<pkg>-<toVersion>`, made safe for a branch name. */
export function branchName(jobId: string): string {
  return `${BRANCH_PREFIX}${jobSlug(jobId)}`;
}
