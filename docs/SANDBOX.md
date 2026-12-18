# Sandbox

Every install, build and test command of a target repository runs in a throwaway Docker
container, never directly on the host. The code is `src/tools/sandbox.ts`; it is
registered as the Omega tool `run_in_sandbox` (risk `medium`, not destructive) and used
by the Tester.

## What a run does

`runInSandbox(worktreePath, command, timeoutMs)`:

1. Builds the `docker run` arguments in a pure function, `buildDockerArgs`.
2. Spawns `docker` with an **argument array**, never through a shell string, so a
   command cannot inject host shell syntax. Inside the container the command runs as
   `["sh", "-c", command]`.
3. Keeps the last 200 lines of stdout and stderr, passed through `redact()`.
4. On timeout, runs `docker kill <name>`. In every case (`finally`) it runs
   `docker rm -f <name>`, on top of `--rm`.
5. Returns `{ exitCode, durationMs, timedOut, stdoutTail, stderrTail }`. A command that
   fails is a result, not an exception. Exit code `-1` means docker never ran it.

## Container settings

| Setting | Value | Why |
|---|---|---|
| Image | `node:22` | Matches the target's Node engine |
| Name | `night-watch-<12 hex>` | Unique, so kill and rm hit exactly this container |
| Mount | worktree → `/work`, working dir `/work` | The only host path the container sees |
| Environment | `CI=true` only | Docker passes no host variables on its own; the `-e` flags are a fixed allowlist, so API keys cannot leak in |
| Memory / CPUs / PIDs | `2g` / `2` / `512` | A runaway test cannot starve the host |
| Privileges | `--security-opt no-new-privileges` | No privilege escalation inside the container |

**Windows paths:** Docker Desktop accepts a native path, so `C:\x\y` is passed as
`-v "C:\x\y:/work"`. Only separators and dot segments are normalized.

## Network

The container uses Docker's **default bridge network**, so it has general outbound
internet access. This is a deliberate trade-off: `npm ci` needs the npm registry, and
Docker cannot allowlist a single host without an extra proxy or firewall layer.

What limits the risk: the container has no environment secrets, mounts only the one
worktree, and is removed after the run. A target's install scripts can still reach the
internet, so run Night Watch only on repositories you are willing to execute code from.
Locking the network down to the registry (a proxy container or an egress firewall) is
a possible later hardening step.

## Tests

- `test/sandbox.args.test.ts`: mount, workdir, limits, env allowlist, no host env leak.
- `test/sandbox.run.test.ts`: tails, timeout kill, cleanup, with `spawn` mocked.
- `test/sandbox.tool.test.ts`: the Omega tool's schema, annotations and execution.
- `test/sandbox.integration.test.ts`: runs `node --version` in a real container. It is
  skipped automatically when `docker info` fails.
