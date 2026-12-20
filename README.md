# Night Watch

[![CI](https://github.com/Harsha2oo5/night-watch/actions/workflows/ci.yml/badge.svg)](https://github.com/Harsha2oo5/night-watch/actions/workflows/ci.yml)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=Harsha2oo5_night-watch&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=Harsha2oo5_night-watch)

Night Watch is an overnight team of AI agents. It tries every pending dependency upgrade of a Node.js repository in a sandbox, tests it, reviews it, and leaves a morning report of what is safe to merge.

Nothing is pushed or merged without a person: each upgrade lives on its own git branch, and its tests run in their own Docker container.

## The agent team

```mermaid
flowchart TD
    IN([input:<br/>target, config, run id]) --> SCOUT

    SCOUT["Scout · tool node<br/>npm outdated + npm audit<br/>→ ranked job list<br/>minus jobs already in the ledger"]
    SCOUT --> ANY{decision:<br/>any jobs?}
    ANY -->|no| REP
    ANY -->|yes| MAP

    subgraph MAP["map · one isolated child run per job (checkpointed per item)"]
        direction TB
        UP["Upgrader · agent<br/>creates the worktree and branch,<br/>upgrades one package,<br/>summarizes breaking changes"]
        TEST["Tester · tool node<br/>Docker: npm ci → build → test<br/>re-runs a failure once"]
        REV["Reviewer · agent<br/>verdict: safe / review / broken<br/>+ a one-line reason"]
        UP --> TEST --> REV
    end

    MAP --> REP
    REP["Reporter · agent<br/>writes reports/morning-&lt;date&gt;-&lt;shift id&gt;.md"]
    REP --> OUT([output:<br/>report path + summary counts])
```

More detail is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## How it survives a crash

- Omega saves a checkpoint after every workflow step.
- The job ledger (`pkg@version → verdict`) is written atomically: a temp file, then a rename. A crash can't leave a half-written file.
- On start, the supervisor looks for an unfinished run and resumes it before it scans for new work.
- Every tool is idempotent, so a step that was cut off is simply run again. Each restart writes a `RESUMED` line to the log.

## Quick start

Prerequisites:

- Node 22.18 or newer
- Docker Desktop, running
- A free [Groq](https://console.groq.com) API key
- Optional: a free [Gemini](https://aistudio.google.com) API key, used as the fallback model

Steps:

1. Copy the environment file and fill in your keys:
   ```bash
   cp .env.example .env
   # then set GROQ_API_KEY (and optionally GEMINI_API_KEY)
   ```
2. Edit `night-watch.config.json` so `targetRepo` points at the repository to upgrade. Adjust `commands` (install, build, test) if the target needs different ones. The test step is killed after `testTimeoutMinutes` (30 by default, at least 1, may be fractional); a timed-out test step is re-run once like a failing one and reported as a failure if it times out or fails again. Install and build keep fixed 15 minute timeouts.
3. Install and start the shift:
   ```bash
   npm install
   npm run shift
   ```

For machine-specific settings, copy night-watch.config.json to night-watch.local.json, edit it, and run with NIGHT_WATCH_CONFIG=night-watch.local.json (`night-watch.local.json` is git-ignored; relative paths in it resolve from its folder):

```bash
NIGHT_WATCH_CONFIG=night-watch.local.json npm run shift
```

```powershell
$env:NIGHT_WATCH_CONFIG="night-watch.local.json"; npm run shift
```

The shift runs for `shiftHours` (7 by default), re-scans every `scanEveryMinutes`, and stops with Ctrl+C.

### Antivirus or corporate proxy HTTPS inspection

If `npm` in the sandbox fails with `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, your antivirus or proxy re-signs HTTPS traffic with a root certificate that Windows trusts but the `node:22` container does not. Export that certificate as PEM to `state/extra-ca.pem` (git-ignored) and set `"sandbox": { "extraCaCertPath": "state/extra-ca.pem" }` in `night-watch.config.json`. Certificate verification stays on. Export steps: [docs/SANDBOX.md](docs/SANDBOX.md#antivirus-or-corporate-proxy-https-inspection).

## The pull-the-plug test

Automated:

```bash
npm run plug-test
```

Manual:

1. Start `npm run shift`.
2. While a job is running, kill the process or pull the power.
3. Start `npm run shift` again.
4. Look for the `RESUMED` line in `runs/<run-id>.log`. Jobs that already finished are not redone.

## Where things go

| Path | Contents |
|---|---|
| `runs/` | Run logs: `<run-id>.log` (readable) and `<run-id>.jsonl` |
| `reports/` | Morning reports: `morning-<date>-<shift id>.md` |
| `state/` | Checkpoints, ledger, memory (git-ignored) |

## Proof

- Real 6-hour run log: (link added after the overnight run)
- Morning report from that run: (link added after the overnight run)

## Built with

- **Tirion** was the main build tool. It wrote the code from step prompts.
- **Claude Code** (Anthropic) was used for environment setup, planning the architecture and step prompts, and running checks and pushes.
- The agents run on **Omega** (`@future-agi/omega`) and **Docker**.
- Models: Groq free tier, with Gemini free tier as fallback.

## CI and code quality

`.github/workflows/ci.yml` runs on every push to `main` and every pull request targeting `main`. It checks out the full history, installs Node 22.18 with the npm cache, then runs `npm ci`, `npm run typecheck` and `npm run coverage`. The coverage run writes `coverage/lcov.info`, which the SonarQube Cloud scan (`SonarSource/sonarqube-scan-action`, pinned to a release tag) reads together with `sonar-project.properties`. The SonarQube Cloud quality gate decides whether the change is acceptable.

Setup: add a `SONAR_TOKEN` repository secret (generated in SonarQube Cloud for the `harsha2oo5` organization). `GITHUB_TOKEN` is provided by GitHub Actions. The workflow only has `contents: read` and `pull-requests: read` permissions.

## License

MIT. See [LICENSE](LICENSE).
