// Worktree tool: gives every upgrade job its own git worktree and branch of the target
// repository, so jobs never touch each other or the target's own checkout. Helpers for
// job ids, slugs and branch names come first; the git work follows.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { tool } from "@future-agi/omega-core";
import { loadConfig } from "../core/config.js";
import { readBaseSha, type ReadBaseShaFn } from "./scan.js";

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

// ---------------------------------------------------------------------------
// Git work
// ---------------------------------------------------------------------------

export const DEFAULT_WORK_DIR = "work";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Runs git with an argument array, so nothing is parsed by a shell. Only local commands
 * are used here: nothing in this module contacts or pushes to a remote.
 */
export async function git(cwd: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      windowsHide: true,
      maxBuffer: GIT_MAX_BUFFER,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const detail = typeof stderr === "string" && stderr.trim() !== "" ? stderr.trim() : String(error);
    throw new Error(`git ${args.join(" ")} failed: ${detail}`, { cause: error });
  }
}

function canonicalPath(target: string): string {
  let resolved = path.resolve(target);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // A path that does not exist yet cannot be resolved further; compare it as given.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** The paths of every worktree of the repository, as git lists them (the main checkout included). */
async function listWorktrees(repo: string): Promise<string[]> {
  const out = await git(repo, ["worktree", "list", "--porcelain"]);
  return out
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => canonicalPath(line.slice("worktree ".length)));
}

export type WorktreeResult = {
  /** Absolute path of the job's worktree. */
  worktreePath: string;
  branch: string;
  /** The commit the branch starts from: the target repository's HEAD. */
  baseSha: string;
};

export interface PrepareWorktreeOptions {
  jobId: string;
  /** Path of the target repository. */
  targetRepo: string;
  /** Folder that holds the worktrees; defaults to `work` in the current directory. */
  workDir?: string | undefined;
  /** Replaceable in tests; defaults to `git rev-parse HEAD` in the target. */
  readBaseSha?: ReadBaseShaFn | undefined;
}

/** Puts an existing worktree back to a clean checkout of the job's branch at the base commit. */
async function resetWorktree(worktreePath: string, branch: string, baseSha: string): Promise<void> {
  // -B also repairs a worktree that was left on another branch or a detached HEAD.
  await git(worktreePath, ["checkout", "--force", "-B", branch, baseSha]);
  await git(worktreePath, ["reset", "--hard", baseSha]);
  await git(worktreePath, ["clean", "-fdx"]);
}

/**
 * Throws away what a run that stopped halfway left in a job's worktree: uncommitted changes and
 * untracked files (build output, a half-installed node_modules). The commits stay, so the upgrade
 * the upgrader made is kept.
 */
export async function cleanWorktree(worktreePath: string): Promise<void> {
  await git(worktreePath, ["reset", "--hard", "HEAD"]);
  await git(worktreePath, ["clean", "-fdx"]);
}

/**
 * Makes `<workDir>/<slug>` a git worktree of the target on a new branch
 * `night-watch/<pkg>-<toVersion>` that starts at the target's current commit. When the
 * worktree already exists (a restart, a re-run) it is reset hard to that commit and
 * cleaned instead, so running this twice gives the same result as once. Throws when git
 * fails, the job id is invalid, or the folder exists but is not a worktree of the target.
 */
export async function prepareWorktree(options: PrepareWorktreeOptions): Promise<WorktreeResult> {
  const slug = jobSlug(options.jobId);
  const branch = `${BRANCH_PREFIX}${slug}`;
  const repo = path.resolve(options.targetRepo);
  const workDir = path.resolve(options.workDir ?? DEFAULT_WORK_DIR);
  const worktreePath = path.join(workDir, slug);
  const baseSha = await (options.readBaseSha ?? readBaseSha)(repo);

  // Forget worktrees whose folder was deleted, so their branch can be used again.
  await git(repo, ["worktree", "prune"]);
  const registered = (await listWorktrees(repo)).includes(canonicalPath(worktreePath));

  if (registered) {
    await resetWorktree(worktreePath, branch, baseSha);
  } else if (existsSync(worktreePath)) {
    // Deleting it could destroy work that is not ours, so a person has to look.
    throw new Error(`${worktreePath} exists but is not a git worktree of ${repo}; remove it and run again`);
  } else {
    await mkdir(workDir, { recursive: true });
    // -B starts the branch at baseSha even when a branch of that name was left behind.
    await git(repo, ["worktree", "add", "--quiet", "-B", branch, worktreePath, baseSha]);
  }
  return { worktreePath, branch, baseSha };
}

type WorktreeToolInput = {
  jobId: string;
};

export interface WorktreeToolDeps {
  /** Where `targetRepo` comes from; defaults to night-watch.config.json. */
  loadSettings?: () => { targetRepo: string };
  workDir?: string;
  readBaseSha?: ReadBaseShaFn;
}

/** Builds the Omega tool; the dependencies are replaceable so tests need no config file. */
export function createWorktreeTool(deps: WorktreeToolDeps = {}) {
  const loadSettings = deps.loadSettings ?? (() => loadConfig());
  return tool<WorktreeToolInput, WorktreeResult>({
    name: "prepare_worktree",
    description:
      "Make work/<job> a git worktree of the target repository on a new branch " +
      "night-watch/<pkg>-<toVersion>, created from the target's current commit. If the worktree " +
      "already exists it is reset hard to that commit and cleaned (git clean -fdx), so the call " +
      "is safe to repeat. Nothing is pushed. Returns { worktreePath, branch, baseSha }.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          minLength: 1,
          description: "The job id from the scan, `<pkg>@<toVersion>`, for example `@types/node@22.1.0`.",
        },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
    annotations: {
      title: "Prepare the job's git worktree and branch",
      // The reset and clean only discard changes inside the job's own worktree.
      risk: "low",
      destructive: false,
      readOnly: false,
      idempotent: true,
      openWorld: false,
    },
    execute: async ({ jobId }) =>
      prepareWorktree({
        jobId,
        targetRepo: loadSettings().targetRepo,
        workDir: deps.workDir,
        readBaseSha: deps.readBaseSha,
      }),
  });
}

/** The tool the Upgrader node uses. */
export const prepareWorktreeTool = createWorktreeTool();
