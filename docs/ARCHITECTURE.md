# Night Watch architecture

Night Watch is a team of Omega agents that works through a Node.js repository's
dependency upgrades overnight, and leaves a morning report of which upgrades are safe
to merge, which need review, and which break the build.

**Main design choices:**
- **Omega owns the workflow and its checkpoints.** Restarting after a crash uses
  Omega's own resume, not a resume system we wrote ourselves.
- **Code does the mechanical work, and models do the judgment.** Listing packages,
  installing them and running tests are plain code. The model reads changelogs,
  explains failures, assigns verdicts and writes the report.
- **Every upgrade is tried in isolation.** Each package gets its own git worktree and
  branch, and its tests run in its own Docker container.
- **Everything is saved to disk, and nothing waits for a person.** That's what lets
  the team run 6+ hours unattended and survive the pull-the-plug test.

Diagrams use Mermaid. GitHub shows them directly. In VS Code, install the
"Markdown Preview Mermaid Support" extension.

---

## 1. System overview

```mermaid
flowchart LR
    subgraph Host["Your computer"]
        SUP["Shift supervisor<br/>(npm run shift)"]
        subgraph Omega["Omega runtime"]
            WF["Night Watch workflow"]
            AG["Agents:<br/>Upgrader, Reviewer, Reporter"]
            TL["Tools:<br/>scan, upgrade, test, changelog"]
        end
        STORE[("Omega run store<br/>state/workflow-runs.json")]
        LEDGER[("Job ledger<br/>state/ledger.json")]
        LOGS["runs/&lt;run-id&gt;.log<br/>runs/&lt;run-id&gt;.jsonl"]
        REPORT["reports/morning-&lt;date&gt;.md"]
        TARGET["targets/&lt;repo&gt;<br/>+ work/&lt;job&gt; worktrees"]
        subgraph Docker["Docker sandbox"]
            CT["One container per job:<br/>npm ci, build, test"]
        end
    end
    LLM["Groq API (free tier, primary)<br/>Google Gemini API (free tier, fallback)"]
    NPM["npm registry<br/>and GitHub releases"]

    SUP -->|start or resume| WF
    WF --> AG
    WF --> TL
    AG -->|prompts| LLM
    TL -->|metadata, changelogs| NPM
    TL -->|run commands| CT
    CT -->|mounts| TARGET
    WF <-->|checkpoint after every step| STORE
    SUP <-->|what's done, across nights| LEDGER
    SUP --> LOGS
    WF --> LOGS
    AG --> REPORT
```

| Part | What it is | Kept between restarts |
|---|---|---|
| Shift supervisor | A long-running Node process: starts a run, resumes an unfinished one, paces the work, re-scans every hour, and stops cleanly on Ctrl+C | No. It reads everything back from disk |
| Night Watch workflow | An Omega `AgentWorkflowRunner` graph (section 2) | Yes, through Omega's `FileWorkflowRunStore` |
| Job ledger | `pkg@version → verdict` for the target's current commit, so a later scan doesn't redo finished work | Yes |
| Run log | One readable line per event, plus JSONL | Appended, never rewritten |
| Docker sandbox | Runs every install, build and test command, never directly on the host | Throwaway |

---

## 2. Agent workflow (Omega graph)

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

    MAP --> BATCH["Batch check · tool node (stretch goal)<br/>all 'safe' upgrades together<br/>on one branch → test"]
    BATCH --> REP
    REP["Reporter · agent<br/>writes reports/morning-&lt;date&gt;.md"]
    REP --> OUT([output:<br/>report path + summary counts])
```

| Node | Omega kind | Model | Tools it may use | Writes |
|---|---|---|---|---|
| Scout | `tool` | none | `scan_dependencies` | Ranked jobs |
| Upgrader | `agent` | `groq:openai/gpt-oss-20b` (fallback `gemini:gemini-3.6-flash`) | `prepare_worktree`, `apply_upgrade`, `fetch_changelog` | Branch, diff summary, changelog notes |
| Tester | `tool` | none | `run_in_sandbox` | Exit codes, durations, failing tests, a flaky flag |
| Reviewer | `agent` | `groq:openai/gpt-oss-120b` (fallback `gemini:gemini-3.6-flash`) | none (it reads its input only) | `{ verdict, reason, risk }` |
| Batch check | `tool` | none | `run_in_sandbox` | Combined result |
| Reporter | `agent` | `groq:openai/gpt-oss-120b` (fallback `gemini:gemini-3.6-flash`) | `write_report` | The morning report |

**Handoffs** are the typed outputs one node passes to the next along the graph's
edges. Omega saves them in each checkpoint. No agent depends on another agent's chat
history: each one has everything it needs in its input.

**Only tools can touch the outside world.** The Reviewer has no tools, and only the
Tester's `run_in_sandbox` can run commands.

---

## 3. One job's lifecycle

```mermaid
stateDiagram-v2
    [*] --> queued: Scout finds an outdated or vulnerable package
    queued --> upgrading: map starts the child run
    upgrading --> testing: branch ready, lockfile updated
    upgrading --> skipped: no install candidate / peer conflict
    testing --> reviewing: tests ran (pass or fail)
    testing --> testing: fail → re-run once (flaky check)
    reviewing --> safe: pass + patch/minor + no breaking notes
    reviewing --> review: pass + major or notable changelog notes
    reviewing --> broken: tests fail on both attempts
    safe --> reported
    review --> reported
    broken --> reported
    skipped --> reported
    reported --> [*]

    note right of testing
        A crash here resumes from
        the start of this step only:
        the worktree is reset first
    end note
```

**Job id:** `<pkg>@<toVersion>`, for the target's base commit. The ledger is keyed by
this id, so a re-scan an hour later skips any job that already has a verdict.

---

## 4. Pull-the-plug resume

```mermaid
sequenceDiagram
    autonumber
    participant You
    participant Sup as Shift supervisor
    participant Store as Omega run store
    participant WF as Workflow runner
    participant Log as runs/*.log

    Sup->>WF: run(nightWatch, input)
    WF->>Store: checkpoint (Scout done)
    WF->>Store: checkpoint (map item 1 done)
    WF->>Log: job lodash@4.17.21 → safe
    Note over WF: map item 2: Tester running
    You-->>Sup: kill the process (Ctrl+C or close the window)
    Sup->>Log: STOPPED (signal) at map item 2 / testing
    Note over Sup,WF: process gone. Checkpoints are on disk
    You->>Sup: npm run shift
    Sup->>Store: find the unfinished run
    Store-->>Sup: run id + last checkpoint
    Sup->>Log: RESUMED run-123 from map item 2 / testing
    Sup->>WF: resume(run id)
    Note over WF: item 1 is NOT redone.<br/>Item 2's worktree is reset,<br/>then its tests are run again
    WF->>Store: checkpoint (map item 2 done)
    WF->>Log: job express@5.1.0 → review
```

**Rules that make resuming safe:**
1. Every tool is **idempotent**, meaning running it twice has the same result as
   running it once. `prepare_worktree` resets the worktree if it already exists, and
   `apply_upgrade` leaves a branch that already has the upgrade unchanged.
2. The ledger is written **atomically**: write a temp file, then rename it. A crash
   can never leave a half-written file.
3. The supervisor **resumes before it scans**: if an unfinished run exists, it
   continues that run instead of starting a new one.
4. Every restart writes a `RESUMED` line, so the log shows the resume for the demo.

---

## 5. The 6-hour shift

```mermaid
flowchart TD
    START([npm run shift]) --> CHK{unfinished<br/>run in store?}
    CHK -->|yes| RES[resume it]
    CHK -->|no| NEW[start a new run]
    RES --> DONE
    NEW --> DONE[run finished → update ledger, write report]
    DONE --> TIME{shift time<br/>left?}
    TIME -->|no| END([write the final morning report, log SHIFT END, exit])
    TIME -->|yes| WAIT[wait for the next scan<br/>default 60 min, heartbeat every 5 min]
    WAIT --> SCAN[re-scan: new advisories,<br/>new releases, retry 'skipped' jobs]
    SCAN --> CHK
```

**Settings** in `night-watch.config.json`:
- `shiftHours`: 7
- `scanEveryMinutes`: 60
- `pauseBetweenJobsSeconds`: 30
- `maxJobsPerRun`: 15
- `maxModelCallsPerJob`: 6
- `retryFlakyOnce`: true

**Free-tier limits:** Scout and Tester use no model. The Upgrader uses Groq's
`gpt-oss-20b`, and only the Reviewer and Reporter use `gpt-oss-120b`. Gemini Flash is
the fallback for all three. A vendor whose key is missing is logged once and left out.
`maxModelCallsPerJob` is enforced by a per-job call counter. Changelog excerpts are cut to about 4,000
characters. Expect about 6 model calls per job.

**Rate limits and busy servers:** every model call goes through one wrapper that
retries HTTP 429 (rate limit) and 503 (server busy) with exponential backoff and
jitter: wait 2 s, doubling each retry up to a 5-minute cap, honouring a `retry-after`
header or Google's `retryDelay` when one is given. Each wait writes a `RATE-LIMITED` or
`MODEL BUSY` line to the log. After 3 failed attempts on the primary (Groq) model the
wrapper tries the fallback (Gemini). If both stay unavailable within a 20-minute total
budget, the job is left unfinished and the next pass picks it up: it is never marked
failed or done. Other errors (400, 401) are not retried. If the requests-per-day budget
runs out, the supervisor pauses until it resets, logging heartbeats meanwhile.
Models are set in the config, so you can switch to a Pro model if your key gets
Pro access.

**Heartbeat:** every 5 minutes, even while waiting, the log gets a line like
`HEARTBEAT idle, next scan 02:00`. That way the log shows 6 continuous hours, with
no unexplained gaps.

---

## 6. Build and quality pipeline

```mermaid
flowchart LR
    T["Tirion<br/>(main build tool)"] -->|commits| G["GitHub repo<br/>main"]
    V["SonarQube via Vortex<br/>(findings while building)"] -.-> T
    G --> GA["GitHub Actions:<br/>npm ci → typecheck → test + coverage<br/>→ SonarQube scan"]
    GA --> QG{"SonarQube Cloud<br/>quality gate"}
    QG -->|Passed| OK([merge / keep going])
    QG -->|Failed| T
```

---

## 7. Repository layout

```
night-watch/
├─ src/
│  ├─ core/
│  │  ├─ config.ts          # loads + validates night-watch.config.json
│  │  ├─ ledger.ts          # atomic JSON ledger: jobId → verdict
│  │  ├─ log.ts             # runs/<id>.log + .jsonl, heartbeat
│  │  ├─ runtime.ts         # OmegaRuntime, Groq/Gemini providers, per-job call counter
│  │  ├─ modelCall.ts       # every model call: 429/503 retries, fallback, unfinished
│  │  └─ shutdown.ts        # SIGINT/SIGTERM → final checkpoint + STOPPED line
│  ├─ tools/
│  │  ├─ scan.ts            # npm outdated/audit → ranked jobs
│  │  ├─ worktree.ts        # prepare_worktree (idempotent)
│  │  ├─ upgrade.ts         # apply_upgrade (one package, lockfile)
│  │  ├─ changelog.ts       # fetch_changelog (registry + GitHub releases)
│  │  ├─ sandbox.ts         # run_in_sandbox (docker run, timeouts)
│  │  └─ report.ts          # write_report
│  ├─ agents/
│  │  ├─ upgrader.agent.json
│  │  ├─ reviewer.agent.json
│  │  └─ reporter.agent.json
│  ├─ workflow/
│  │  └─ night-watch.workflow.json
│  ├─ verdict.ts            # deterministic pre-rules the Reviewer must respect
│  └─ shift.ts              # supervisor entry point (npm run shift)
├─ test/                    # Vitest unit + resume tests
├─ state/   (git-ignored)   # Omega run store, ledger
├─ runs/                    # run logs (committed after the real run)
├─ reports/                 # morning reports (committed)
├─ targets/ (git-ignored)   # cloned target repo
├─ work/    (git-ignored)   # per-job worktrees
├─ docs/  ARCHITECTURE.md · BUILD_BRIEF.md
├─ night-watch.config.json
├─ .env.example             # GROQ_API_KEY= and GEMINI_API_KEY=
├─ sonar-project.properties
├─ .github/workflows/ci.yml
├─ LICENSE (MIT)
└─ README.md
```

---

## 8. Verdict rules

The Reviewer's model makes the final call, but `verdict.ts` enforces these rules
first, so the model can't mark a failing upgrade as safe:

| Tests | Version jump | Security fix | Changelog flags breaking changes | Verdict |
|---|---|---|---|---|
| fail on both runs | any | any | any | **broken** (always) |
| pass | major | any | any | **review** at least |
| pass | patch or minor | yes | no | **safe**, listed first as a security fix |
| pass | patch or minor | no | yes | **review** |
| pass | patch or minor | no | no | **safe** |
| fail once, then pass | any | any | any | the verdict above, plus a **flaky test** warning |

---

## 9. What each judging criterion sees

| Criterion | Where to look |
|---|---|
| Tirion + SonarQube (25) | Commit history built by Tirion, the Vortex findings fixed as it built, a green gate on `main` |
| Omega (25) | Separate agent specs per role, a workflow graph with `map`/`decision`, Omega checkpoints and resume, the 6h log |
| Work together (20) | Night Watch's own code is held to the same SonarQube gate, and the demo shows Tirion fixing a Sonar finding |
| "Would a real team leave this running?" (20) | Sandboxed commands, one branch per upgrade, nothing pushed or merged without a person, a short report |
| Demo (10) | See plan/07 |
