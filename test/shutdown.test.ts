import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { LogEvent } from "../src/core/log.js";
import { FORCED_EXIT_CODE, defaultSignals, installShutdown } from "../src/core/shutdown.js";

function setup(signals?: readonly string[]) {
  const source = new EventEmitter();
  const events: LogEvent[] = [];
  const exit = vi.fn<(code: number) => void>();
  const shutdown = installShutdown({
    logger: { log: (event) => events.push(event) },
    source,
    exit,
    ...(signals === undefined ? {} : { signals }),
  });
  return { source, events, exit, shutdown };
}

describe("shutdown", () => {
  it("does nothing until a signal arrives", () => {
    const { shutdown, exit, events } = setup();
    expect(shutdown.drain.aborted).toBe(false);
    expect(shutdown.signal).toBeUndefined();
    expect(exit).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("drains on the first signal without exiting or logging yet", () => {
    const { source, shutdown, exit, events } = setup();
    source.emit("SIGINT");
    expect(shutdown.drain.aborted).toBe(true);
    expect(shutdown.signal).toBe("SIGINT");
    expect(exit).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("logs STOPPED and exits 0 when finish is called after the drain", () => {
    const { source, shutdown, exit, events } = setup();
    source.emit("SIGTERM");
    shutdown.finish();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "STOPPED", outcome: "SIGTERM" });
    expect(events[0]?.message).toContain("checkpoint saved");
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(source.listenerCount("SIGTERM")).toBe(0);
  });

  it("exits at once on a second signal", () => {
    const { source, shutdown, exit, events } = setup();
    source.emit("SIGINT");
    source.emit("SIGINT");
    expect(exit).toHaveBeenCalledExactlyOnceWith(FORCED_EXIT_CODE);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "STOPPED", outcome: "SIGINT" });
    expect(events[0]?.message).toContain("second signal");
    expect(shutdown.drain.aborted).toBe(true);
  });

  it("counts a different signal as the second one", () => {
    const { source, exit } = setup();
    source.emit("SIGTERM");
    source.emit("SIGINT");
    expect(exit).toHaveBeenCalledExactlyOnceWith(FORCED_EXIT_CODE);
  });

  it("finish without a signal still logs STOPPED and exits 0", () => {
    const { shutdown, exit, events } = setup();
    shutdown.finish();
    expect(events[0]).toMatchObject({ event: "STOPPED" });
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("dispose removes the listeners and ignores later signals", () => {
    const { source, shutdown, exit } = setup(["SIGINT", "SIGBREAK"]);
    expect(source.listenerCount("SIGBREAK")).toBe(1);
    shutdown.dispose();
    expect(source.listenerCount("SIGINT")).toBe(0);
    expect(source.listenerCount("SIGBREAK")).toBe(0);
    source.emit("SIGINT");
    expect(shutdown.drain.aborted).toBe(false);
    expect(exit).not.toHaveBeenCalled();
  });

  it("listens for SIGBREAK only on Windows", () => {
    expect(defaultSignals("win32")).toEqual(["SIGINT", "SIGTERM", "SIGBREAK"]);
    expect(defaultSignals("linux")).toEqual(["SIGINT", "SIGTERM"]);
  });
});
