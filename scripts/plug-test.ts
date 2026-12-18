// `npm run plug-test`: the pull-the-plug demo.
//
// Builds the test fixture in a temp folder, starts the shift as a real child process (fake models,
// stubbed tools: no Docker, no network, no API keys), kills it hard while job 2's tests run,
// starts it again on the same state folder, and prints what was resumed and what was skipped.
// The temp folder is removed at the end, also when something fails.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { THREE_JOBS, createHarness } from "../test/helpers/workflowHarness.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHILD = path.join(ROOT, "scripts", "plug-child.ts");

/** Tester step that never returns in the first process: install, build, test of job 1, then job 2's install. */
const HANG_AT = 4;
const START_TIMEOUT_MS = 120_000;

interface Running {
  child: ChildProcess;
  exited: Promise<number | null>;
  stderr: () => string;
}

function launch(dir: string, key: string, phase: 1 | 2): Running {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD], {
    cwd: ROOT,
    env: {
      ...process.env,
      PLUG_DIR: dir,
      PLUG_KEY: key,
      PLUG_PHASE: String(phase),
      PLUG_HANG_AT: phase === 1 ? String(HANG_AT) : "0",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return { child, exited, stderr: () => stderr };
}

function journalLines(dir: string): string[] {
  const file = path.join(dir, "calls.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : [];
}

/** Waits until the first process says it is stuck inside job 2's tests. */
async function waitForHang(dir: string, running: Running): Promise<void> {
  let gone = false;
  void running.exited.then(() => {
    gone = true;
  });
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (!journalLines(dir).includes("P1 HANGING")) {
    if (gone || Date.now() > deadline) {
      throw new Error(`the first process never reached job 2's tests\n${running.stderr().slice(-800)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The hard kill: no signal handler runs and nothing drains (TerminateProcess on Windows, SIGKILL elsewhere). */
async function killHard(running: Running): Promise<void> {
  running.child.kill("SIGKILL");
  await running.exited;
}

function logRecords(dir: string, runId: string): Array<Record<string, string>> {
  const file = path.join(dir, "runs", `${runId}.jsonl`);
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, string>);
}

/** Jobs named by `<kind>:<jobId>` events of one phase, in order of first appearance. */
function jobsOf(lines: readonly string[], phase: 1 | 2): string[] {
  const jobs: string[] = [];
  for (const line of lines) {
    const found = new RegExp(`^P${phase} (?:worktree|upgrade|reset|test):(.+)$`).exec(line);
    const job = found?.[1];
    if (job !== undefined && !jobs.includes(job)) {
      jobs.push(job);
    }
  }
  return jobs;
}

function stepsOf(lines: readonly string[], phase: 1 | 2, job: string): string {
  const kinds = lines.flatMap((line) => {
    const found = new RegExp(`^P${phase} (worktree|upgrade|reset|test):${job.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}$`).exec(line);
    return found?.[1] === undefined ? [] : [found[1]];
  });
  const counts = new Map<string, number>();
  for (const kind of kinds) {
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts].map(([kind, n]) => (n > 1 ? `${kind} x${n}` : kind)).join(", ");
}

function resumedLines(dir: string): string[] {
  const names = ["shift-plug", "night-watch-e2e"];
  return names.flatMap((name) =>
    logRecords(dir, name)
      .filter((record) => record.event === "RESUMED")
      .map((record) => `${name}.log  RESUMED  ${record.message ?? ""}`.trimEnd()),
  );
}

/** Prints the story; returns the problems found (empty when the resume did what it should). */
function report(dir: string): string[] {
  const lines = journalLines(dir);
  const first = jobsOf(lines, 1);
  const second = jobsOf(lines, 2);
  const skipped = first.filter((job) => !second.includes(job));
  const resumed = first.filter((job) => second.includes(job));
  const fresh = second.filter((job) => !first.includes(job));
  const resumedLog = resumedLines(dir);

  const out: string[] = ["", "Process 1 (killed hard during job 2's tests):"];
  for (const job of first) {
    out.push(`  ${job}: ${stepsOf(lines, 1, job)}`);
  }
  out.push("", "Process 2 (started again on the same state folder):");
  resumedLog.forEach((line) => out.push(`  ${line}`));
  for (const job of skipped) {
    out.push(`  SKIPPED  ${job}: already done, nothing ran again`);
  }
  for (const job of resumed) {
    out.push(`  RESUMED  ${job}: ${stepsOf(lines, 2, job)} (from its test step, worktree reset first)`);
  }
  for (const job of fresh) {
    out.push(`  RAN      ${job}: ${stepsOf(lines, 2, job)}`);
  }
  console.log(out.join("\n"));

  const problems: string[] = [];
  if (skipped.length !== 1 || resumed.length !== 1 || fresh.length !== 1) {
    problems.push(`expected 1 skipped, 1 resumed and 1 fresh job; got ${skipped.length}, ${resumed.length}, ${fresh.length}`);
  }
  if (resumed.some((job) => /(?:^|, )(?:worktree|upgrade)\b/.test(stepsOf(lines, 2, job)))) {
    problems.push("the resumed job ran its worktree or upgrade step again");
  }
  if (!resumedLog.some((line) => line.includes("RESUMED"))) {
    problems.push("no RESUMED line in the run log");
  }
  return problems;
}

async function main(): Promise<number> {
  const key = randomBytes(32).toString("base64");
  const fixture = createHarness({ outdated: THREE_JOBS, storeKey: key });
  try {
    console.log(`plug-test: fixture in ${fixture.dir}`);
    console.log("plug-test: starting the shift (process 1)...");
    const first = launch(fixture.dir, key, 1);
    await waitForHang(fixture.dir, first);
    console.log("plug-test: job 2's tests are running; killing process 1 hard");
    await killHard(first);

    console.log("plug-test: starting the shift again (process 2)...");
    const second = launch(fixture.dir, key, 2);
    const code = await second.exited;
    if (code !== 0) {
      console.error(`plug-test: process 2 exited with ${code}\n${second.stderr().slice(-800)}`);
      return 1;
    }
    const problems = report(fixture.dir);
    if (problems.length > 0) {
      console.error(`\nplug-test FAILED:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
      return 1;
    }
    console.log("\nplug-test OK: the run resumed where it stopped and nothing finished was redone");
    return 0;
  } finally {
    fixture.cleanup();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`plug-test failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
