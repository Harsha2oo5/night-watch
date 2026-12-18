import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redact } from "../src/core/redact.js";
import type { SandboxResult } from "../src/tools/sandbox.js";
import {
  AUDIT_COMMAND,
  OUTDATED_COMMAND,
  SCAN_TIMEOUT_MS,
  createScanTool,
  decodeNpmOutput,
  readBaseSha,
  scanDependencies,
  scanDependenciesTool,
  type SandboxFn,
  type ScanOptions,
} from "../src/tools/scan.js";

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/scan/${name}`, import.meta.url), "utf8");
}

/** What `base64 -w0 | tr -d '='` prints for `text`. */
function encode(text: string): string {
  return Buffer.from(text, "utf8").toString("base64").replace(/=+$/, "");
}

function sandboxResult(overrides: Partial<SandboxResult> = {}): SandboxResult {
  return { exitCode: 0, durationMs: 5, timedOut: false, stdoutTail: "", stderrTail: "", ...overrides };
}

/** A fake sandbox that answers the two npm commands with the given JSON texts. */
function fakeSandbox(outdated: string, audit: string) {
  return vi.fn<SandboxFn>(async (_worktree, command) => {
    const text = command === OUTDATED_COMMAND ? outdated : audit;
    return sandboxResult({ stdoutTail: encode(text) });
  });
}

const SHA = "c".repeat(40);
const readSha = async (): Promise<string> => SHA;

function options(sandbox: SandboxFn, extra: Partial<ScanOptions> = {}): ScanOptions {
  return {
    targetRepo: path.resolve("targets", "shop"),
    maxJobs: 15,
    ledger: { has: () => false },
    sandbox,
    readBaseSha: readSha,
    ...extra,
  };
}

describe("decodeNpmOutput", () => {
  it("decodes the unpadded base64 line the command printed", () => {
    const json = '{"a":"é"}';
    expect(Buffer.from(json).toString("base64")).toMatch(/=$/);
    expect(decodeNpmOutput(sandboxResult({ stdoutTail: `${encode(json)}\n` }), "npm x")).toEqual({
      ok: true,
      value: json,
    });
  });

  it("reports a timeout", () => {
    const result = decodeNpmOutput(sandboxResult({ timedOut: true, exitCode: -1 }), "npm outdated");
    expect(result).toEqual({ ok: false, error: "npm outdated timed out" });
  });

  it("reports empty output with the exit code and the last line of stderr", () => {
    const result = decodeNpmOutput(
      sandboxResult({ exitCode: 125, stderrTail: "docker: Cannot connect to the Docker daemon\n\n" }),
      "npm audit",
    );
    expect(result).toEqual({
      ok: false,
      error: "npm audit produced no output (exit code 125): docker: Cannot connect to the Docker daemon",
    });
  });

  it("reports empty output without a detail when stderr is empty", () => {
    const result = decodeNpmOutput(sandboxResult({ exitCode: 0 }), "npm audit");
    expect(result).toEqual({ ok: false, error: "npm audit produced no output (exit code 0)" });
  });

  it("rejects output that is not the encoded JSON", () => {
    const result = decodeNpmOutput(sandboxResult({ stdoutTail: "npm WARN deprecated foo" }), "npm audit");
    expect(result).toEqual({ ok: false, error: "npm audit output was not the expected encoded JSON" });
  });

  it("keeps the recorded reports intact through the sandbox's secret redaction", () => {
    for (const name of ["outdated.json", "audit.json"]) {
      const encoded = encode(fixture(name));
      expect(redact(encoded)).toBe(encoded);
    }
  });
});

describe("scanDependencies", () => {
  it("runs both npm commands in the target repo and returns the ranked jobs", async () => {
    const sandbox = fakeSandbox(fixture("outdated.json"), fixture("audit.json"));
    const result = await scanDependencies(options(sandbox));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.baseSha).toBe(SHA);
    expect(result.jobs.map((j) => j.jobId)).toEqual([
      "lodash@4.17.21",
      "express@5.1.0",
      "axios@1.13.2",
      "dayjs@1.11.13",
      "typescript@5.9.3",
      "rimraf@6.0.1",
      "uuid@13.0.0",
      "vitest@3.2.4",
    ]);
    expect(result).toMatchObject({ candidates: 8, alreadyDone: 0, cutByCap: 0, warnings: [] });
    expect(sandbox.mock.calls).toEqual([
      [path.resolve("targets", "shop"), OUTDATED_COMMAND, SCAN_TIMEOUT_MS],
      [path.resolve("targets", "shop"), AUDIT_COMMAND, SCAN_TIMEOUT_MS],
    ]);
  });

  it("drops jobs the ledger holds for this commit and caps the list", async () => {
    const ledger = { has: (jobId: string, sha: string) => jobId === "express@5.1.0" && sha === SHA };
    const sandbox = fakeSandbox(fixture("outdated.json"), fixture("audit.json"));
    const result = await scanDependencies(options(sandbox, { ledger, maxJobs: 2 }));
    expect(result.ok && result.jobs.map((j) => j.jobId)).toEqual(["lodash@4.17.21", "axios@1.13.2"]);
    expect(result).toMatchObject({ candidates: 8, alreadyDone: 1, cutByCap: 5 });
  });

  it("carries the warnings about skipped packages", async () => {
    const sandbox = fakeSandbox(fixture("outdated-edge.json"), fixture("audit-clean.json"));
    const result = await scanDependencies(options(sandbox));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.jobs.map((j) => j.jobId)).toEqual(["react@19.1.0"]);
    expect(result.warnings).toHaveLength(4);
  });

  it("returns no jobs when nothing is outdated", async () => {
    const result = await scanDependencies(options(fakeSandbox("{}", fixture("audit-clean.json"))));
    expect(result).toMatchObject({ ok: true, jobs: [], candidates: 0 });
  });

  it("returns an error when npm outdated prints nothing", async () => {
    const sandbox = vi.fn<SandboxFn>(async () => sandboxResult({ exitCode: 1 }));
    const result = await scanDependencies(options(sandbox));
    expect(result).toEqual({ ok: false, error: "npm outdated produced no output (exit code 1)" });
    expect(sandbox).toHaveBeenCalledTimes(1);
  });

  it("returns an error when npm outdated prints invalid JSON", async () => {
    const result = await scanDependencies(options(fakeSandbox("{ oops", fixture("audit.json"))));
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.error).toMatch(/npm outdated output is not valid JSON/);
  });

  it("returns an error when npm audit reports a failure", async () => {
    const result = await scanDependencies(options(fakeSandbox("{}", fixture("audit-error.json"))));
    expect(!result.ok && result.error).toMatch(/npm audit failed: ENOLOCK/);
  });

  it("returns an error when the sandbox times out", async () => {
    const sandbox = vi.fn<SandboxFn>(async () => sandboxResult({ timedOut: true, exitCode: -1 }));
    expect(await scanDependencies(options(sandbox))).toEqual({
      ok: false,
      error: "npm outdated timed out",
    });
  });

  it("returns an error, and does not throw, when the sandbox or git fails", async () => {
    const broken = vi.fn<SandboxFn>(async () => {
      throw new Error("Sandbox worktree path must be absolute");
    });
    expect(await scanDependencies(options(broken))).toEqual({
      ok: false,
      error: "scan failed: Sandbox worktree path must be absolute",
    });

    const noGit = fakeSandbox("{}", "{}");
    const result = await scanDependencies(
      options(noGit, { readBaseSha: async () => Promise.reject(new Error("not a git repository")) }),
    );
    expect(result).toEqual({ ok: false, error: "scan failed: not a git repository" });
    expect(noGit).not.toHaveBeenCalled();
  });

  it("returns an error for a thrown non-Error value", async () => {
    const result = await scanDependencies(
      options(fakeSandbox("{}", "{}"), { readBaseSha: () => Promise.reject("plain text") }),
    );
    expect(result).toEqual({ ok: false, error: "scan failed: plain text" });
  });
});

describe("readBaseSha", () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("returns the commit of the repository it is pointed at", async () => {
    expect(await readBaseSha(process.cwd())).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it("rejects for a folder that is not a git repository", async () => {
    const folder = mkdtempSync(path.join(tmpdir(), "night-watch-scan-"));
    folders.push(folder);
    await expect(readBaseSha(folder)).rejects.toThrow();
  });
});

describe("scan_dependencies tool", () => {
  const defaults = { targetRepo: path.resolve("targets", "from-config"), maxJobsPerRun: 2 };

  function toolWith(sandbox: SandboxFn, loadSettings = () => defaults) {
    return createScanTool({ loadSettings, openLedger: () => ({ has: () => false }), sandbox, readBaseSha: readSha });
  }

  it("is registered with a strict input schema and a low-risk annotation", () => {
    expect(scanDependenciesTool.name).toBe("scan_dependencies");
    const schema = scanDependenciesTool.inputSchema as {
      type: string;
      additionalProperties: boolean;
      required?: string[];
      properties: Record<string, { type: string; minimum?: number }>;
    };
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required ?? []).toEqual([]);
    expect(Object.keys(schema.properties).sort()).toEqual(["maxJobs", "targetRepo"]);
    expect(schema.properties.maxJobs).toMatchObject({ type: "integer", minimum: 1 });
    expect(scanDependenciesTool.annotations).toMatchObject({ risk: "low", destructive: false });
  });

  it("scans the repository and cap given in the input, without reading the config", async () => {
    const sandbox = fakeSandbox(fixture("outdated.json"), fixture("audit.json"));
    const loadSettings = vi.fn(() => defaults);
    const tool = toolWith(sandbox, loadSettings);
    const result = await tool.execute({ targetRepo: path.resolve("targets", "given"), maxJobs: 1 }, {} as never);
    expect(result.ok && result.jobs.map((j) => j.jobId)).toEqual(["lodash@4.17.21"]);
    expect(sandbox.mock.calls[0]?.[0]).toBe(path.resolve("targets", "given"));
    expect(loadSettings).not.toHaveBeenCalled();
  });

  it("falls back to the config for what the input leaves out", async () => {
    const sandbox = fakeSandbox(fixture("outdated.json"), fixture("audit.json"));
    const result = await toolWith(sandbox).execute({}, {} as never);
    expect(result.ok && result.jobs).toHaveLength(2);
    expect(sandbox.mock.calls[0]?.[0]).toBe(defaults.targetRepo);

    const partial = await toolWith(sandbox).execute({ maxJobs: 3 }, {} as never);
    expect(partial.ok && partial.jobs).toHaveLength(3);
  });

  it("returns an error result when the config cannot be loaded", async () => {
    const sandbox = fakeSandbox("{}", "{}");
    const tool = toolWith(sandbox, () => {
      throw new Error("Invalid config night-watch.config.json");
    });
    expect(await tool.execute({}, {} as never)).toEqual({
      ok: false,
      error: "scan failed: Invalid config night-watch.config.json",
    });
    expect(sandbox).not.toHaveBeenCalled();
  });

  it("passes scan errors through as results", async () => {
    const sandbox = fakeSandbox("", "{}");
    const result = await toolWith(sandbox).execute({}, {} as never);
    expect(result).toEqual({ ok: false, error: "npm outdated produced no output (exit code 0)" });
  });
});
