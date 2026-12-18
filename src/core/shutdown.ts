// Safe shutdown: the first SIGINT/SIGTERM (SIGBREAK on Windows) asks the running workflow to
// drain, meaning it stops after the checkpoint it is writing. Everything on disk stays valid, so
// the next start resumes it. A second signal exits at once. Signals come from an injectable
// emitter, so tests use an EventEmitter and never touch the real process.
import type { RunLogger } from "./log.js";

/** The part of `process` (or an EventEmitter in tests) that delivers signals. */
export interface SignalSource {
  on(signal: string, listener: () => void): unknown;
  off(signal: string, listener: () => void): unknown;
}

export interface ShutdownOptions {
  logger: Pick<RunLogger, "log">;
  /** Defaults to the real process. */
  source?: SignalSource;
  /** Defaults to `defaultSignals()`. */
  signals?: readonly string[];
  /** Ends the process. Defaults to `exitProcess`; replaceable in tests. */
  exit?: (code: number) => void;
}

export interface Shutdown {
  /** Aborted by the first signal; pass it to the workflow as its `drain` option. */
  readonly drain: AbortSignal;
  /** Name of the first signal received, if any. */
  readonly signal: string | undefined;
  /** Logs STOPPED, stops listening and exits 0. Call it once the run has drained. */
  finish(): void;
  /** Stops listening without exiting. */
  dispose(): void;
}

/** Exit code of a forced exit: 128 + SIGINT. */
export const FORCED_EXIT_CODE = 130;

/** The one place that ends the process. */
export function exitProcess(code: number): void {
  process.exit(code);
}

/** SIGINT and SIGTERM everywhere, plus SIGBREAK (Ctrl+Break, closing the window) on Windows. */
export function defaultSignals(platform: string = process.platform): readonly string[] {
  return platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
}

export function installShutdown(options: ShutdownOptions): Shutdown {
  const { logger, source = process, signals = defaultSignals(), exit = exitProcess } = options;
  const controller = new AbortController();
  const listeners = new Map<string, () => void>();
  let first: string | undefined;

  function dispose(): void {
    for (const [name, listener] of listeners) {
      source.off(name, listener);
    }
    listeners.clear();
  }

  function onSignal(name: string): void {
    if (first === undefined) {
      first = name;
      controller.abort();
      return;
    }
    logger.log({ event: "STOPPED", outcome: name, message: "second signal: exiting without waiting" });
    dispose();
    exit(FORCED_EXIT_CODE);
  }

  for (const name of signals) {
    const listener = (): void => onSignal(name);
    listeners.set(name, listener);
    source.on(name, listener);
  }

  return {
    drain: controller.signal,
    get signal() {
      return first;
    },
    finish(): void {
      const by = first === undefined ? "" : `${first}: `;
      logger.log({ event: "STOPPED", outcome: first, message: `${by}checkpoint saved, run can be resumed` });
      dispose();
      exit(0);
    },
    dispose,
  };
}
