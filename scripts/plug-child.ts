// Child process of `npm run plug-test` (scripts/plug-test.ts). Not meant to be run by hand.
//
// It runs the real shift supervisor (runShift) and the real workflow runner over the test
// fixture: fake models and stubbed tools from test/helpers/workflowHarness.ts, so there is no
// Docker, no network and no API key. Nothing in src/ is switched into a fake mode; this file
// does the wiring, and src/shift.ts is unchanged.
//
// Environment (set by the parent): PLUG_DIR (state folder), PLUG_KEY (run store key),
// PLUG_PHASE (1 or 2), PLUG_HANG_AT (phase 1 only: the tester step that never returns).
import { appendFileSync } from "node:fs";
import path from "node:path";
import { createRunLogger } from "../src/core/log.js";
import { createRunner, runShift } from "../src/shift.js";
import { THREE_JOBS, createHarness } from "../test/helpers/workflowHarness.js";

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is not set; run this through "npm run plug-test"`);
  }
  return value;
}

const dir = required("PLUG_DIR");
const phase = required("PLUG_PHASE");
const hangAt = Number(process.env.PLUG_HANG_AT ?? "0");
const journal = path.join(dir, "calls.log");

/** One line per stub call, written at once: it must survive a hard kill. */
function note(text: string): void {
  appendFileSync(journal, `P${phase} ${text}\n`, "utf8");
}

const harness = createHarness({
  dir,
  storeKey: required("PLUG_KEY"),
  outdated: THREE_JOBS,
  onEvent: note,
  onTestStep: (calls) => {
    if (hangAt > 0 && calls.testSteps === hangAt) {
      // Keeps the process alive while this call never returns, until the parent kills it.
      setInterval(() => undefined, 60_000);
      note("HANGING");
      return new Promise<void>(() => undefined);
    }
    return undefined;
  },
});

const drain = new AbortController();
const runner = createRunner(harness.options({ drain: drain.signal }));
const logger = createRunLogger({ runId: "shift-plug", dir: harness.logDir });

// The demo stops the shift after one run (a start or a resume), so the child exits by itself.
const result = await runShift({
  config: harness.config,
  logger,
  drain: drain.signal,
  runner: {
    findUnfinished: () => runner.findUnfinished(),
    start: async () => {
      const finished = await runner.start();
      drain.abort();
      return finished;
    },
    resume: async (recordId) => {
      const finished = await runner.resume(recordId);
      drain.abort();
      return finished;
    },
  },
  writeFinalReport: () => "plug demo",
});
note(`DONE ${result.reason}`);
process.exit(0);
