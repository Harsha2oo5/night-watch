# Build brief: Dependency Night Watch

Instructions for Tirion, the main build tool for this project. Build in small steps,
keep the SonarQube Cloud quality gate passing on `main`, and commit after each step.

## What it does

A team of Omega agents that works overnight on a target Node.js repository. It finds
outdated and vulnerable dependencies, tries each upgrade on its own branch, runs the
tests, and leaves a morning report that says which upgrades are safe to merge, which
are risky, and why.

## Agents and handoffs

| Agent | Job | Hands off to |
|---|---|---|
| Scout | Runs `npm outdated --json` and `npm audit --json` on the target repo; writes one job per package to the queue, ranked by severity, then by semver jump (patch, minor, major). | Upgrader |
| Upgrader | Takes the next job, creates branch `night-watch/<pkg>-<version>`, upgrades that one package, reads its changelog or release notes for breaking changes. | Tester |
| Tester | Installs, then runs the target's build and test commands, inside the Docker sandbox; records pass/fail, duration and the failing test names. Re-runs a failure once to tell a flaky test from a real break. | Reviewer |
| Reviewer | Judges each result: `safe` (tests pass, patch/minor), `review` (tests pass, major or notable changelog notes), `broken` (tests fail, with the likely cause). | Reporter |
| Reporter | Writes `reports/morning-<date>-<shift id>.md`: summary first, then a table per verdict, with branch names, test evidence and the changelog lines that matter. | none |

Each handoff is a saved record, not a chat message, so any agent can pick up the
work from the record alone.

## Saved progress (pull-the-plug test)

See docs/ARCHITECTURE.md, sections 3 and 4.
- Omega owns the workflow checkpoints: use `AgentWorkflowRunner` with a
  `FileWorkflowRunStore` at `state/workflow-runs.json`, and a `map` node so each job
  has its own checkpointed child run.
- A small ledger (`state/ledger.json`, written atomically) records `pkg@version →
  verdict` for the target's base commit, so later scans skip finished jobs.
- On start, the supervisor resumes any unfinished run before scanning. Never redo a
  finished step. A job stopped in `upgrading` or `testing` restarts from the
  beginning of that step only, after its worktree is reset (every tool is idempotent).
- Handle Ctrl+C and process kill: the state on disk must always be valid.

## Logging (6-hour unattended run)

- Append one line per event to `runs/<run-id>.log`: ISO timestamp, agent, job, step,
  outcome, duration. Plain text, readable by a person.
- Also write `runs/<run-id>.jsonl` for machines.
- Log starts, resumes after a restart, handoffs and errors.
- Never log secrets or full environment variables.
- The agents must not stop to ask a person questions during the run.
- Pace the work (a short pause between jobs, and a re-scan every hour) so one run
  can last 6+ hours on a real target without burning tokens on idle loops.

## Target repository

Use a real public Node.js project with outdated dependencies, cloned into
`targets/<name>/` (git-ignored), or a fork. Its path and its build and test commands
come from `night-watch.config.json`.

## Quality and repo rules

- TypeScript, strict mode, with unit tests for the queue, state store, resume logic
  and verdict rules. Keep test coverage high enough for the SonarQube gate.
- No secrets in the repo: keys only in `.env` (git-ignored); keep `.env.example`.
- An open-source license (MIT) and a README covering what the agents do, how to run
  them, how to run the pull-the-plug test, and every AI tool used to build it
  (Tirion as the main tool; also list Claude Code, used for environment setup and
  planning).
- Do not change or weaken the SonarQube quality gate.
