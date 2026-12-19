import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

// Replaces the docker process, so the tool can run without Docker.
const spawnControl = vi.hoisted(() => ({ calls: [] as string[][] }));

vi.mock("node:child_process", () => ({
  spawn: (_command: string, args: string[]): ChildProcess => {
    spawnControl.calls.push(args);
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      if (args[0] === "run") {
        child.stdout.write("v22.0.0\n");
      }
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 0);
    });
    return child as unknown as ChildProcess;
  },
}));

const { MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, runInSandboxTool } = await import(
  "../src/tools/sandbox.js"
);

describe("run_in_sandbox tool", () => {
  it("is registered with a strict input schema", () => {
    expect(runInSandboxTool.name).toBe("run_in_sandbox");
    const schema = runInSandboxTool.inputSchema as {
      type: string;
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, { type: string; minimum?: number; maximum?: number }>;
    };
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort()).toEqual(["command", "timeoutMs", "worktreePath"]);
    expect(Object.keys(schema.properties).sort()).toEqual(["command", "timeoutMs", "worktreePath"]);
    expect(schema.properties.timeoutMs).toMatchObject({
      type: "integer",
      minimum: MIN_TIMEOUT_MS,
      maximum: MAX_TIMEOUT_MS,
    });
  });

  it("is annotated medium risk and not destructive", () => {
    expect(runInSandboxTool.annotations).toMatchObject({
      risk: "medium",
      destructive: false,
      readOnly: false,
    });
  });

  it("runs the command in the sandbox and returns its result", async () => {
    spawnControl.calls.length = 0;
    const result = await runInSandboxTool.execute(
      { worktreePath: "C:\\work\\job", command: "node --version", timeoutMs: 30_000 },
      {} as never,
    );
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, stdoutTail: "v22.0.0" });
    expect(spawnControl.calls.find((args) => args[0] === "run")?.slice(-3)).toEqual(["sh", "-c", "node --version"]);
  });
});
