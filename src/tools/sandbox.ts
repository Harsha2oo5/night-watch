// Sandbox runner: every install, build and test command of a target repository runs
// inside a throwaway Docker container, never directly on the host.
import path from "node:path";

export const SANDBOX_IMAGE = "node:22";
export const CONTAINER_WORKDIR = "/work";
export const CONTAINER_NAME_PREFIX = "night-watch-";

/**
 * The only environment variables a container receives. Docker passes nothing from the
 * host on its own, so API keys cannot leak in; this list is the complete allowlist.
 */
export const SANDBOX_ENV: Readonly<Record<string, string>> = { CI: "true" };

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
  const envArgs = Object.entries(SANDBOX_ENV).flatMap(([key, value]) => ["-e", `${key}=${value}`]);

  // Network: the default bridge. `npm ci` needs the npm registry, and Docker cannot
  // allowlist a single host without a proxy, so the container gets general outbound
  // access (see docs/SANDBOX.md). It still has no secrets to send anywhere.
  return [
    "run",
    "--rm",
    "--name",
    input.name,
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
    "-w",
    CONTAINER_WORKDIR,
    ...envArgs,
    input.image ?? SANDBOX_IMAGE,
    "sh",
    "-c",
    input.command,
  ];
}
