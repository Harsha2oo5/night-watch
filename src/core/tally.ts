// What a shift counts as its runs go by, for the morning report's run stats. One tally is shared
// by every run of the shift (each run builds its own model runtime), so it lives outside them.

export interface ShiftTally {
  /** Every model call attempt made through the retry wrapper: a retry counts again. */
  readonly modelCalls: number;
  recordModelCall(): void;
}

export function createTally(): ShiftTally {
  let modelCalls = 0;
  return {
    get modelCalls(): number {
      return modelCalls;
    },
    recordModelCall(): void {
      modelCalls += 1;
    },
  };
}
