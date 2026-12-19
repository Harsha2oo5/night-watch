// Sandbox runner: every install, build and test command of a target repository runs
// inside a throwaway Docker container, never directly on the host.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { tool } from "@future-agi/omega-core";
import type { RunLogger } from "../core/log.js";
import { redact } from "../core/redact.js";

export const SANDBOX_IMAGE = "node:22";
export const CONTAINER_WORKDIR = "/work";
export const CONTAINER_NAME_PREFIX = "night-watch-";
/** Label every sandbox container carries, so containers left by an earlier process can be found. */
export const SANDBOX_LABEL_KEY = "night-watch.sandbox";
export const SANDBOX_LABEL = `${SANDBOX_LABEL_KEY}=1`;

/**
 * The only environment variables a container receives. Docker passes nothing from the
 * host on its own, so API keys cannot leak in; this list is the complete allowlist.
 */
export const SANDBOX_ENV: Readonly<Record<string, string>> = { CI: "true" };

/** Where the extra CA certificate is mounted (read-only) inside the container. */
export const CONTAINER_EXTRA_CA_PATH = "/certs/extra-ca.pem";

/**
 * Added to the allowlist only when an extra CA certificate is configured. They make node
 * and npm trust that certificate in addition to the built-in ones; verification stays on.
 */
export const EXTRA_CA_ENV: Readonly<Record<string, string>> = {
  NODE_EXTRA_CA_CERTS: CONTAINER_EXTRA_CA_PATH,
  NPM_CONFIG_CAFILE: CONTAINER_EXTRA_CA_PATH,
};

export const DEFAULT_LIMITS = {
  memory: "2g",
  cpus: "2",
  pidsLimit: 512,
} as const;

export interface DockerArgsInput {
  /** Unique container name, so the runner can kill and remove exactly this container. */
  name: string;
  /** Absolute host path of the job's git worktree. */
  worktreePath: string;
  /** Shell command to run inside the container. */
  command: string;
  image?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  /** Absolute host path of a PEM file to trust in addition to the image's certificates. */
  extraCaCertPath?: string | undefined;
}

let configuredExtraCaCertPath: string | undefined;

/**
 * Sets the extra CA certificate every later sandbox run trusts (from `sandbox.extraCaCertPath`
 * in the config); `undefined` clears it.
 */
export function setSandboxExtraCaCertPath(certPath: string | undefined): void {
  configuredExtraCaCertPath = certPath;
}

/**
 * Returns the host path in the form Docker Desktop accepts for `-v`. On Windows, a
 * native path such as `C:\x\y` works as is (`-v "C:\x\y:/work"`), so only the
 * separators of a mixed path are normalized. The path must be absolute.
 */
export function toDockerHostPath(hostPath: string): string {
  const isWindowsPath = /^[A-Za-z]:[\\/]/.test(hostPath);
  if (isWindowsPath) {
    return path.win32.normalize(hostPath);
  }
  if (!path.posix.isAbsolute(hostPath)) {
    throw new Error(`Sandbox worktree path must be absolute, got "${hostPath}"`);
  }
  return path.posix.normalize(hostPath);
}

/**
 * Builds the argument list for `docker run`. The command is never put in a shell
 * string on the host: it is one array element, run in the container as `sh -c`.
 */
export function buildDockerArgs(input: DockerArgsInput): string[] {
  const limits = {
    memory: input.memory ?? DEFAULT_LIMITS.memory,
    cpus: input.cpus ?? DEFAULT_LIMITS.cpus,
    pidsLimit: input.pidsLimit ?? DEFAULT_LIMITS.pidsLimit,
  };
  const extraCa = input.extraCaCertPath;
  const env = extraCa ? { ...SANDBOX_ENV, ...EXTRA_CA_ENV } : SANDBOX_ENV;
  const envArgs = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  const extraCaMount = extraCa ? ["-v", `${toDockerHostPath(extraCa)}:${CONTAINER_EXTRA_CA_PATH}:ro`] : [];

  // Network: the default bridge. `npm ci` needs the npm registry, and Docker cannot
  // allowlist a single host without a proxy, so the container gets general outbound
  // access (see docs/SANDBOX.md). It still has no secrets to send anywhere.
  return [
    "run",
    "--rm",
    "--name",
    input.name,
    "--label",
    SANDBOX_LABEL,
    "--memory",
    limits.memory,
    "--cpus",
    limits.cpus,
    "--pids-limit",
    String(limits.pidsLimit),
    "--security-opt",
    "no-new-privileges",
    "-v",
    `${toDockerHostPath(input.worktreePath)}:${CONTAINER_WORKDIR}`,
    ...extraCaMount,
    "-w",
    CONTAINER_WORKDIR,
    ...envArgs,
    input.image ?? SANDBOX_IMAGE,
    "sh",
    "-c",
    input.command,
  ];
}

export const TAIL_LINES = 200;
/** Exit code reported when docker itself could not be started or the run timed out. */
export const EXIT_NOT_RUN = -1;

export type SandboxResult = {
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  stdoutTail: string;
  stderrTail: string;
};

/** The part of `child_process.spawn` the runner uses, so tests can replace it. */
export type SpawnFn = (command: string, args: string[]) => ChildProcess;

export interface RunOptions {
  spawn?: SpawnFn;
  image?: string;
  /** Overrides the generated container name (tests only). */
  containerName?: string;
  /** Overrides the configured extra CA certificate (tests only). */
  extraCaCertPath?: string;
}

function defaultSpawn(command: string, args: string[]): ChildProcess {
  // No shell: `args` is an array, so nothing is parsed or expanded on the host. The
  // docker CLI inherits the host environment (it needs PATH and DOCKER_HOST), but a
  // container only gets what buildDockerArgs passes with -e.
  return nodeSpawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
}

/** Keeps the last `maxLines` lines of a stream without holding the whole output. */
export class TailBuffer {
  private readonly lines: string[] = [];
  private partial = "";

  constructor(private readonly maxLines: number = TAIL_LINES) {}

  push(chunk: string): void {
    const parts = (this.partial + chunk).split(/\r?\n/);
    this.partial = parts.pop() ?? "";
    this.lines.push(...parts);
    if (this.lines.length > this.maxLines) {
      this.lines.splice(0, this.lines.length - this.maxLines);
    }
  }

  /** The kept lines, plus any unfinished last line. */
  toString(): string {
    const all = this.partial === "" ? this.lines : [...this.lines, this.partial];
    return all.slice(-this.maxLines).join("\n");
  }
}

/** Runs one short docker command (kill, rm) and waits for it; a failure to start it is not fatal. */
function runDockerHelper(spawnFn: SpawnFn, args: string[]): Promise<void> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnFn("docker", args);
    } catch {
      resolve();
      return;
    }
    // Output is not needed, but an undrained pipe could block the helper.
    child.stdout?.resume();
    child.stderr?.resume();
    child.once("error", () => resolve());
    child.once("close", () => resolve());
  });
}

/** Runs one docker command and collects its stdout; `ok` is false when it failed or could not start. Never throws. */
function runDockerCapture(spawnFn: SpawnFn, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnFn("docker", args);
    } catch {
      resolve({ ok: false, stdout: "" });
      return;
    }
    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.resume();
    child.once("error", () => resolve({ ok: false, stdout }));
    child.once("close", (code: number | null) => resolve({ ok: code === 0, stdout }));
  });
}

export interface RemoveStaleOptions {
  spawn?: SpawnFn;
  /** Where the removal is reported (a WARN line); nothing is logged when no container was left. */
  logger?: Pick<RunLogger, "log">;
}

/**
 * Removes sandbox containers an earlier process left running (a hard kill stops the docker
 * client but not the container). Call it once at the start of a shift, before any run starts
 * or resumes. Never throws: when docker is missing or fails, it logs that and goes on.
 * Returns the ids it removed.
 */
export async function removeStaleSandboxes(options: RemoveStaleOptions = {}): Promise<string[]> {
  const spawnFn = options.spawn ?? defaultSpawn;
  const warn = (message: string): void => {
    try {
      options.logger?.log({ event: "WARN", agent: "sandbox", message });
    } catch {
      // Logging must not make the cleanup fail.
    }
  };
  try {
    const listed = await runDockerCapture(spawnFn, ["ps", "-q", "--filter", `label=${SANDBOX_LABEL}`]);
    if (!listed.ok) {
      warn("could not list stale sandbox containers (is docker available?); continuing");
      return [];
    }
    const ids = listed.stdout.split(/\s+/).filter((id) => id !== "");
    const removed: string[] = [];
    for (const id of ids) {
      if ((await runDockerCapture(spawnFn, ["rm", "-f", id])).ok) {
        removed.push(id);
      }
    }
    if (ids.length > 0) {
      const failed = ids.length - removed.length;
      warn(
        `removed ${removed.length} stale sandbox container(s) left by an earlier process: ${removed.join(", ")}` +
          (failed > 0 ? `; ${failed} could not be removed` : ""),
      );
    }
    return removed;
  } catch (error) {
    warn(`stale sandbox cleanup failed: ${error instanceof Error ? error.message : String(error)}; continuing`);
    return [];
  }
}

/**
 * Runs `command` in a fresh container with `worktreePath` mounted at /work. Kills the
 * container on timeout and always removes it, so nothing is left behind. Never throws
 * for a failing command: the outcome is in the result.
 */
export async function runInSandbox(
  worktreePath: string,
  command: string,
  timeoutMs: number,
  options: RunOptions = {},
): Promise<SandboxResult> {
  const spawnFn = options.spawn ?? defaultSpawn;
  const name = options.containerName ?? `${CONTAINER_NAME_PREFIX}${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const args = buildDockerArgs({
    name,
    worktreePath,
    command,
    image: options.image,
    extraCaCertPath: options.extraCaCertPath ?? configuredExtraCaCertPath,
  });
  const stdout = new TailBuffer();
  const stderr = new TailBuffer();
  const started = Date.now();
  let timedOut = false;
  let exitCode = EXIT_NOT_RUN;

  // A container with this name left by an earlier process would still be running on the same worktree.
  await runDockerHelper(spawnFn, ["rm", "-f", name]);

  try {
    const child = spawnFn("docker", args);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: string) => stderr.push(chunk));

    exitCode = await new Promise<number>((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true;
        // Kill the container itself; killing only the docker client would leave it running.
        void runDockerHelper(spawnFn, ["kill", name]).then(() => child.kill());
      }, timeoutMs);
      child.once("error", (error: Error) => {
        clearTimeout(timer);
        stderr.push(`failed to start docker: ${error.message}\n`);
        resolve(EXIT_NOT_RUN);
      });
      child.once("close", (code: number | null) => {
        clearTimeout(timer);
        resolve(code ?? EXIT_NOT_RUN);
      });
    });
  } finally {
    // The container normally went away with --rm; this covers a kill, a crash or a hang.
    await runDockerHelper(spawnFn, ["rm", "-f", name]);
  }

  return {
    exitCode,
    durationMs: Date.now() - started,
    timedOut,
    // Test output can echo secrets from the target's own files, so it is redacted too.
    stdoutTail: redact(stdout.toString()),
    stderrTail: redact(stderr.toString()),
  };
}

export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 3_600_000;

type RunInSandboxInput = {
  worktreePath: string;
  command: string;
  timeoutMs: number;
};

/**
 * The Omega tool the Tester node uses. Risk is medium: it runs arbitrary commands, but
 * only inside a throwaway container with no secrets, limited resources and one mounted
 * worktree. It is not destructive: it changes nothing outside that worktree.
 */
export const runInSandboxTool = tool<RunInSandboxInput, SandboxResult>({
  name: "run_in_sandbox",
  description:
    "Run a shell command in a throwaway Docker container (node:22) with the job's git worktree " +
    "mounted at /work. Returns the exit code, duration, whether it timed out, and the last 200 " +
    "lines of stdout and stderr.",
  inputSchema: {
    type: "object",
    properties: {
      worktreePath: {
        type: "string",
        minLength: 1,
        description: "Absolute host path of the job's git worktree.",
      },
      command: {
        type: "string",
        minLength: 1,
        description: "Shell command to run in the container, for example `npm ci`.",
      },
      timeoutMs: {
        type: "integer",
        minimum: MIN_TIMEOUT_MS,
        maximum: MAX_TIMEOUT_MS,
        description: "Kill the container after this many milliseconds.",
      },
    },
    required: ["worktreePath", "command", "timeoutMs"],
    additionalProperties: false,
  },
  annotations: {
    title: "Run a command in the Docker sandbox",
    risk: "medium",
    destructive: false,
    readOnly: false,
    idempotent: true,
    openWorld: true,
  },
  execute: async ({ worktreePath, command, timeoutMs }) =>
    runInSandbox(worktreePath, command, timeoutMs),
});
