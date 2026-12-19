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

**Leftover containers:** killing the Node process (`taskkill /F`, a power cut) stops the
`docker` client but not the container, which keeps running on its worktree. Every container
carries the label `night-watch.sandbox=1`. `npm run shift` calls `removeStaleSandboxes()`
once at the start, before it starts or resumes any run: it runs `docker ps -q --filter
label=night-watch.sandbox=1` and `docker rm -f` on each result, and logs a `WARN` line. Before
it starts a run, `runInSandbox` also removes any container of the same name. A docker
failure there is logged and never stops the shift.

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

## Antivirus or corporate proxy HTTPS inspection
Some antivirus tools (for example Avast Web Shield) and corporate proxies re-sign HTTPS
traffic with their own root certificate. Windows trusts it, but the `node:22` container
does not, so `npm` in the sandbox fails with `UNABLE_TO_VERIFY_LEAF_SIGNATURE`.
Trust that certificate; do not turn the antivirus or TLS checks off.

1. Export the root certificate as PEM into `state/extra-ca.pem` (`state/` is git-ignored).
   In PowerShell, adjust the `*Avast*` filter to the issuer's name:
   ```powershell
   $cert = Get-ChildItem Cert:\CurrentUser\Root, Cert:\LocalMachine\Root | Where-Object Subject -like '*Avast*' | Select-Object -First 1
   $b64 = [Convert]::ToBase64String($cert.RawData, 'InsertLineBreaks')
   "-----BEGIN CERTIFICATE-----`n$b64`n-----END CERTIFICATE-----" | Set-Content -Encoding ascii state\extra-ca.pem
   ```
2. Add `"sandbox": { "extraCaCertPath": "state/extra-ca.pem" }` to `night-watch.config.json`
   (a relative path resolves from the config file's folder; the file must exist).

The file is mounted read-only at `/certs/extra-ca.pem`, and `NODE_EXTRA_CA_CERTS` and
`NPM_CONFIG_CAFILE` point to it. Certificate verification stays on. When the setting is
unset, the container arguments are unchanged.

## Tests

- `test/sandbox.args.test.ts`: mount, workdir, limits, env allowlist, no host env leak, extra CA mount and env.
- `test/sandbox.run.test.ts`: tails, timeout kill, cleanup, stale-container removal, with `spawn` mocked.
- `test/sandbox.tool.test.ts`: the Omega tool's schema, annotations and execution.
- `test/sandbox.integration.test.ts`: runs `node --version` in a real container. It is
  skipped automatically when `docker info` fails.
