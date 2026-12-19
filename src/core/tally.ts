// What a shift counts as its runs go by, for the morning report's run stats. One tally is shared
// by every run of the shift (each run builds its own model runtime), so it lives outside them.

export interface ShiftTally {
  /** Every model call attempt made through the retry wrapper: a retry counts again. */
  readonly modelCalls: number;
  /** Ids of the jobs the scans of the shift found (a job found again counts once). */
  readonly scanned: ReadonlySet<string>;
  recordModelCall(): void;
  recordScanned(jobIds: Iterable<string>): void;
}

export function createTally(): ShiftTally {
  let modelCalls = 0;
  const scanned = new Set<string>();
  return {
    get modelCalls(): number {
      return modelCalls;
    },
    scanned,
    recordModelCall(): void {
      modelCalls += 1;
    },
    recordScanned(jobIds: Iterable<string>): void {
      for (const jobId of jobIds) {
        scanned.add(jobId);
      }
    },
  };
}
