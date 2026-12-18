// Upgrade tool: upgrades one package inside the Docker sandbox and commits package.json
// and the lockfile on the job's branch. Idempotent, and nothing is ever pushed.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { tool } from "@future-agi/omega-core";
import { redact } from "../core/redact.js";
import { runInSandbox, type SandboxResult } from "./sandbox.js";
import { git, parseJobId } from "./worktree.js";

export const UPGRADE_TIMEOUT_MS = 10 * 60 * 1000;
export const COMMIT_PREFIX = "night-watch: ";
/** Longest piece of npm output kept in a failure reason. */
export const REASON_TAIL_CHARS = 1_000;
const REASON_TAIL_LINES = 15;
const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json"] as const;
const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
const RECENT_COMMITS = 100;
const FALLBACK_IDENTITY = ["-c", "user.name=Night Watch", "-c", "user.email=night-watch@localhost"] as const;

export type UpgradeResult =
  | { ok: true; commit: string; message: string }
  | { alreadyApplied: true }
  | { skipped: true; reason: string }
  | { ok: false; reason: string };

export type RunSandboxFn = (worktreePath: string, command: string, timeoutMs: number) => Promise<SandboxResult>;

export interface ApplyUpgradeOptions {
  jobId: string;
  worktreePath: string;
  /** Replaceable in tests; defaults to the Docker sandbox. */
  runSandbox?: RunSandboxFn | undefined;
  timeoutMs?: number | undefined;
}

/** Drops a range operator (`^`, `~`, `>=`, `=`, `v`) so `^4.17.21` compares as `4.17.21`. */
function bareVersion(spec: string): string {
  return spec.trim().replace(/^(?:[\^~=v]|>=)+\s*/, "");
}

type PackageJson = Partial<Record<(typeof DEPENDENCY_SECTIONS)[number], Record<string, unknown>>>;

/** The version spec package.json lists for `pkg`, or undefined when it is not a direct dependency. */
function listedSpec(worktreePath: string, pkg: string): string | undefined {
  const manifest = JSON.parse(readFileSync(path.join(worktreePath, "package.json"), "utf8")) as PackageJson;
  for (const section of DEPENDENCY_SECTIONS) {
    const spec = manifest[section]?.[pkg];
    if (typeof spec === "string") {
      return spec;
    }
  }
  return undefined;
}

/** Whether a commit on the current branch already carries this upgrade's message. */
async function hasUpgradeCommit(worktreePath: string, pkg: string, toVersion: string): Promise<boolean> {
  const subjects = await git(worktreePath, ["log", `-n${RECENT_COMMITS}`, "--format=%s"]).catch(() => "");
  const head = `${COMMIT_PREFIX}${pkg} `;
  const tail = ` → ${toVersion}`;
  return subjects.split(/\r?\n/).some((line) => line.startsWith(head) && line.endsWith(tail));
}

function outputTail(result: SandboxResult): string {
  const text = [result.stderrTail, result.stdoutTail].filter((part) => part.trim() !== "").join("\n");
  const lines = text.split("\n").slice(-REASON_TAIL_LINES).join("\n");
  return redact(lines).slice(-REASON_TAIL_CHARS);
}

function failureReason(result: SandboxResult, timeoutMs: number): string {
  if (result.timedOut) {
    return `npm install timed out after ${Math.round(timeoutMs / 1000)}s`;
  }
  return `npm install exited with code ${result.exitCode}: ${outputTail(result)}`;
}

/** `git commit` needs an author; use a fixed one only when the repository has none configured. */
async function identityArgs(worktreePath: string): Promise<readonly string[]> {
  const email = await git(worktreePath, ["config", "user.email"]).catch(() => "");
  return email.trim() === "" ? FALLBACK_IDENTITY : [];
}

async function commitUpgrade(worktreePath: string, message: string): Promise<UpgradeResult> {
  const files = ["package.json", ...LOCKFILES.filter((name) => existsSync(path.join(worktreePath, name)))];
  await git(worktreePath, ["add", "--", ...files]);
  const staged = await git(worktreePath, ["status", "--porcelain", "--", ...files]);
  if (staged.trim() === "") {
    return { alreadyApplied: true };
  }
  const identity = await identityArgs(worktreePath);
  await git(worktreePath, [...identity, "commit", "--quiet", "--no-verify", "--no-gpg-sign", "-m", message, "--", ...files]);
  const commit = (await git(worktreePath, ["rev-parse", "HEAD"])).trim();
  return { ok: true, commit, message };
}

/**
 * Runs `npm install <pkg>@<toVersion> --save-exact=false` in the sandbox, then commits
 * package.json and the lockfile on the worktree's current branch. Safe to repeat: when the
 * branch already has the upgrade commit, or package.json already lists the version, nothing
 * runs and `{ alreadyApplied: true }` comes back. A peer-dependency conflict (ERESOLVE) is
 * reported as `{ skipped, reason }`; any other failure as `{ ok: false, reason }`. Never throws.
 */
export async function applyUpgrade(options: ApplyUpgradeOptions): Promise<UpgradeResult> {
  const runSandbox = options.runSandbox ?? runInSandbox;
  const timeoutMs = options.timeoutMs ?? UPGRADE_TIMEOUT_MS;
  try {
    const { pkg, toVersion } = parseJobId(options.jobId);
    const worktreePath = path.resolve(options.worktreePath);
    const spec = listedSpec(worktreePath, pkg);
    if ((spec !== undefined && bareVersion(spec) === toVersion) || (await hasUpgradeCommit(worktreePath, pkg, toVersion))) {
      return { alreadyApplied: true };
    }

    const from = spec === undefined ? "unknown" : bareVersion(spec);
    // pkg and toVersion passed parseJobId's character checks, so quoting is only a second guard.
    const result = await runSandbox(worktreePath, `npm install '${pkg}@${toVersion}' --save-exact=false`, timeoutMs);
    if (result.exitCode !== 0) {
      if (!result.timedOut && /ERESOLVE/.test(`${result.stderrTail}\n${result.stdoutTail}`)) {
        return { skipped: true, reason: `peer dependency conflict (ERESOLVE): ${outputTail(result)}` };
      }
      return { ok: false, reason: failureReason(result, timeoutMs) };
    }
    return await commitUpgrade(worktreePath, `${COMMIT_PREFIX}${pkg} ${from} → ${toVersion}`);
  } catch (error) {
    return { ok: false, reason: redact(error instanceof Error ? error.message : String(error)).slice(0, REASON_TAIL_CHARS) };
  }
}

type UpgradeToolInput = {
  jobId: string;
  worktreePath: string;
};

export interface UpgradeToolDeps {
  runSandbox?: RunSandboxFn;
  timeoutMs?: number;
}

/** Builds the Omega tool; the sandbox runner is replaceable so tests need no Docker. */
export function createUpgradeTool(deps: UpgradeToolDeps = {}) {
  return tool<UpgradeToolInput, UpgradeResult>({
    name: "apply_upgrade",
    description:
      "Upgrade the job's package in its worktree: run `npm install <pkg>@<toVersion> --save-exact=false` " +
      "in the Docker sandbox, then commit package.json and the lockfile on the job's branch with the " +
      "message `night-watch: <pkg> <from> → <to>`. Safe to repeat: returns { alreadyApplied: true } " +
      "when the upgrade is already there. A peer-dependency conflict returns { skipped: true, reason }; " +
      "another npm failure returns { ok: false, reason }. Nothing is pushed.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          minLength: 1,
          description: "The job id from the scan, `<pkg>@<toVersion>`, for example `lodash@4.17.21`.",
        },
        worktreePath: {
          type: "string",
          minLength: 1,
          description: "Absolute host path of the job's git worktree, from prepare_worktree.",
        },
      },
      required: ["jobId", "worktreePath"],
      additionalProperties: false,
    },
    annotations: {
      title: "Upgrade one package and commit it on the job's branch",
      risk: "medium",
      destructive: false,
      readOnly: false,
      idempotent: true,
      openWorld: true,
    },
    execute: async ({ jobId, worktreePath }) =>
      applyUpgrade({ jobId, worktreePath, runSandbox: deps.runSandbox, timeoutMs: deps.timeoutMs }),
  });
}

/** The tool the Upgrader node uses. */
export const applyUpgradeTool = createUpgradeTool();
