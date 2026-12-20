import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_COMMANDS,
  DEFAULT_MODELS,
  DEFAULT_SETTINGS,
  loadConfig,
  parseConfig,
  resolveConfigPath,
} from "../src/core/config.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "night-watch-config-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function problemsOf(raw: unknown): readonly string[] {
  try {
    parseConfig(raw, dir);
  } catch (error) {
    if (error instanceof ConfigError) {
      return error.problems;
    }
    throw error;
  }
  throw new Error("expected parseConfig to throw a ConfigError");
}

describe("parseConfig defaults", () => {
  it("fills every default from a minimal config", () => {
    const config = parseConfig({ targetRepo: "targets/app" }, dir);
    expect(config.targetRepo).toBe(path.resolve(dir, "targets/app"));
    expect(config.commands).toEqual(DEFAULT_COMMANDS);
    expect(config.models).toEqual(DEFAULT_MODELS);
    expect(config).toMatchObject(DEFAULT_SETTINGS);
  });

  it("uses Groq primaries with a Gemini fallback", () => {
    const { models } = parseConfig({ targetRepo: "x" }, dir);
    expect(models.upgrader).toEqual({
      model: "groq:openai/gpt-oss-20b",
      fallback: "gemini:gemini-3.6-flash",
    });
    expect(models.reviewer.model).toBe("groq:openai/gpt-oss-120b");
    expect(models.reporter.model).toBe("groq:openai/gpt-oss-120b");
  });

  it("keeps an absolute targetRepo as given and trims strings", () => {
    const absolute = path.resolve(dir, "abs-target");
    const config = parseConfig({ targetRepo: `  ${absolute} `, commands: { test: " npm run t " } }, dir);
    expect(config.targetRepo).toBe(absolute);
    expect(config.commands.test).toBe("npm run t");
  });

  it("uses the working directory when no base directory is given", () => {
    expect(parseConfig({ targetRepo: "x" }).targetRepo).toBe(path.resolve("x"));
  });
});

describe("parseConfig overrides", () => {
  it("accepts custom values, partial models and zero pause", () => {
    const config = parseConfig(
      {
        targetRepo: "t",
        shiftHours: 0.5,
        scanEveryMinutes: 5,
        pauseBetweenJobsSeconds: 0,
        maxJobsPerRun: 3,
        maxModelCallsPerJob: 2,
        retryFlakyOnce: false,
        testTimeoutMinutes: 2.5,
        commands: { install: "pnpm i" },
        models: { reviewer: { model: "gemini:gemini-3.6-pro" } },
      },
      dir,
    );
    expect(config).toMatchObject({
      shiftHours: 0.5,
      scanEveryMinutes: 5,
      pauseBetweenJobsSeconds: 0,
      maxJobsPerRun: 3,
      maxModelCallsPerJob: 2,
      retryFlakyOnce: false,
      testTimeoutMinutes: 2.5,
    });
    expect(config.commands).toEqual({ ...DEFAULT_COMMANDS, install: "pnpm i" });
    expect(config.models.reviewer).toEqual({
      model: "gemini:gemini-3.6-pro",
      fallback: DEFAULT_MODELS.reviewer.fallback,
    });
    expect(config.models.upgrader).toEqual(DEFAULT_MODELS.upgrader);
  });
});

describe("parseConfig validation errors", () => {
  it("rejects a non-object file", () => {
    expect(problemsOf([])[0]).toContain("must contain a JSON object");
    expect(problemsOf(null)[0]).toContain("got null");
    expect(problemsOf("text")[0]).toContain('got "text"');
  });

  it("requires targetRepo", () => {
    expect(problemsOf({})).toEqual(["targetRepo: required (path of the Node.js repository to upgrade)"]);
  });

  it("rejects a targetRepo that is not a string", () => {
    expect(problemsOf({ targetRepo: 5 })[0]).toContain("targetRepo: must be a non-empty path string, got 5");
    expect(problemsOf({ targetRepo: "  " })[0]).toContain("non-empty path string");
  });

  it("rejects unknown top-level keys, naming the allowed ones", () => {
    const [problem] = problemsOf({ targetRepo: "t", shiftHour: 3 });
    expect(problem).toContain("shiftHour: unknown setting");
    expect(problem).toContain("shiftHours");
  });

  it("rejects bad numbers with the key, the rule and the value", () => {
    const problems = problemsOf({
      targetRepo: "t",
      shiftHours: 0,
      scanEveryMinutes: 1.5,
      pauseBetweenJobsSeconds: -1,
      maxJobsPerRun: "many",
      maxModelCallsPerJob: null,
    });
    expect(problems).toEqual([
      "shiftHours: must be a number >= 0.01, got 0",
      "scanEveryMinutes: must be an integer >= 1, got 1.5",
      "pauseBetweenJobsSeconds: must be an integer >= 0, got -1",
      'maxJobsPerRun: must be an integer >= 1, got "many"',
      "maxModelCallsPerJob: must be an integer >= 1, got null",
    ]);
  });

  it("defaults testTimeoutMinutes to 30 and accepts a fractional value of at least 1", () => {
    expect(parseConfig({ targetRepo: "t" }, dir).testTimeoutMinutes).toBe(30);
    expect(parseConfig({ targetRepo: "t", testTimeoutMinutes: 1 }, dir).testTimeoutMinutes).toBe(1);
    expect(parseConfig({ targetRepo: "t", testTimeoutMinutes: 45.5 }, dir).testTimeoutMinutes).toBe(45.5);
  });

  it("rejects a testTimeoutMinutes below 1, or not a finite number", () => {
    expect(problemsOf({ targetRepo: "t", testTimeoutMinutes: 0.5 })).toEqual([
      "testTimeoutMinutes: must be a number >= 1, got 0.5",
    ]);
    expect(problemsOf({ targetRepo: "t", testTimeoutMinutes: "30" })).toEqual([
      'testTimeoutMinutes: must be a number >= 1, got "30"',
    ]);
    expect(problemsOf({ targetRepo: "t", testTimeoutMinutes: Number.NaN })[0]).toContain("testTimeoutMinutes: must be a number");
  });

  it("rejects NaN-like values that JSON cannot carry but a caller might pass", () => {
    expect(problemsOf({ targetRepo: "t", shiftHours: Number.POSITIVE_INFINITY })[0]).toContain(
      "shiftHours: must be a number",
    );
  });

  it("rejects a non-boolean retryFlakyOnce", () => {
    expect(problemsOf({ targetRepo: "t", retryFlakyOnce: "yes" })).toEqual([
      'retryFlakyOnce: must be true or false, got "yes"',
    ]);
  });

  it("rejects bad command settings", () => {
    const problems = problemsOf({
      targetRepo: "t",
      commands: { install: "", build: 3, lint: "x" },
    });
    expect(problems).toContain("commands.lint: unknown setting (allowed: install, build, test)");
    expect(problems).toContain('commands.install: must be a non-empty string, got ""');
    expect(problems).toContain("commands.build: must be a non-empty string, got 3");
  });

  it("rejects sections that are not objects", () => {
    const problems = problemsOf({ targetRepo: "t", commands: "npm test", models: [] });
    expect(problems).toEqual([
      'commands: must be an object, got "npm test"',
      "models: must be an object, got []",
    ]);
  });

  it("rejects bad model settings", () => {
    const problems = problemsOf({
      targetRepo: "t",
      models: {
        scout: { model: "groq:x" },
        upgrader: { model: "no-provider", fallback: 7, extra: true },
        reviewer: "groq:openai/gpt-oss-120b",
      },
    });
    expect(problems).toContain("models.scout: unknown setting (allowed: upgrader, reviewer, reporter)");
    expect(problems).toContain('models.upgrader.model: must look like "provider:model", got "no-provider"');
    expect(problems).toContain("models.upgrader.fallback: must be a non-empty string, got 7");
    expect(problems).toContain("models.upgrader.extra: unknown setting (allowed: model, fallback)");
    expect(problems).toContain('models.reviewer: must be an object, got "groq:openai/gpt-oss-120b"');
  });

  it("reports every problem at once in the error message", () => {
    let message = "";
    try {
      parseConfig({ shiftHours: "x", retryFlakyOnce: 1 }, dir, "my.json");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("Invalid config my.json:");
    expect(message).toContain("  - targetRepo: required");
    expect(message).toContain("  - shiftHours: must be a number");
    expect(message).toContain("  - retryFlakyOnce: must be true or false");
  });
});

describe("sandbox.extraCaCertPath", () => {
  it("is unset by default", () => {
    const config = parseConfig({ targetRepo: "t" }, dir);
    expect(config.sandbox).toEqual({});
    expect(config.sandbox.extraCaCertPath).toBeUndefined();
    expect(parseConfig({ targetRepo: "t", sandbox: {} }, dir).sandbox).toEqual({});
  });

  it("resolves a relative path against the config folder", () => {
    mkdirSync(path.join(dir, "state"));
    const pem = path.join(dir, "state", "extra-ca.pem");
    writeFileSync(pem, "-----BEGIN CERTIFICATE-----\n");
    const config = parseConfig({ targetRepo: "t", sandbox: { extraCaCertPath: "state/extra-ca.pem" } }, dir);
    expect(config.sandbox.extraCaCertPath).toBe(pem);
  });

  it("keeps an absolute path that exists", () => {
    const pem = path.join(dir, "abs.pem");
    writeFileSync(pem, "x");
    const config = parseConfig({ targetRepo: "t", sandbox: { extraCaCertPath: ` ${pem} ` } }, dir);
    expect(config.sandbox.extraCaCertPath).toBe(pem);
  });

  it("rejects a file that does not exist", () => {
    const problems = problemsOf({ targetRepo: "t", sandbox: { extraCaCertPath: "missing.pem" } });
    expect(problems).toEqual([`sandbox.extraCaCertPath: file not found: ${path.join(dir, "missing.pem")}`]);
  });

  it("rejects a directory, a non-string and unknown sandbox keys", () => {
    expect(problemsOf({ targetRepo: "t", sandbox: { extraCaCertPath: "." } })[0]).toContain("file not found");
    expect(problemsOf({ targetRepo: "t", sandbox: { extraCaCertPath: 5 } })).toEqual([
      "sandbox.extraCaCertPath: must be a non-empty path string, got 5",
    ]);
    expect(problemsOf({ targetRepo: "t", sandbox: { strictSsl: false } })).toEqual([
      "sandbox.strictSsl: unknown setting (allowed: extraCaCertPath)",
    ]);
    expect(problemsOf({ targetRepo: "t", sandbox: "yes" })).toEqual(['sandbox: must be an object, got "yes"']);
  });
});

describe("resolveConfigPath", () => {
  it("defaults to night-watch.config.json in the working directory when the variable is unset", () => {
    expect(resolveConfigPath({})).toBe(path.resolve("night-watch.config.json"));
  });

  it("treats an empty or blank variable as unset", () => {
    expect(resolveConfigPath({ NIGHT_WATCH_CONFIG: "" })).toBe(path.resolve("night-watch.config.json"));
    expect(resolveConfigPath({ NIGHT_WATCH_CONFIG: "   " })).toBe(path.resolve("night-watch.config.json"));
  });

  it("resolves a relative path from the working directory", () => {
    expect(resolveConfigPath({ NIGHT_WATCH_CONFIG: "night-watch.local.json" })).toBe(
      path.resolve("night-watch.local.json"),
    );
    expect(resolveConfigPath({ NIGHT_WATCH_CONFIG: " conf/x.json " })).toBe(path.resolve("conf", "x.json"));
  });

  it("keeps an absolute path as given", () => {
    const absolute = path.join(dir, "elsewhere", "my.json");
    expect(resolveConfigPath({ NIGHT_WATCH_CONFIG: absolute })).toBe(absolute);
  });

  it("reads process.env by default", () => {
    const previous = process.env.NIGHT_WATCH_CONFIG;
    process.env.NIGHT_WATCH_CONFIG = "from-env.json";
    try {
      expect(resolveConfigPath()).toBe(path.resolve("from-env.json"));
    } finally {
      if (previous === undefined) {
        delete process.env.NIGHT_WATCH_CONFIG;
      } else {
        process.env.NIGHT_WATCH_CONFIG = previous;
      }
    }
  });
});

describe("loadConfig", () => {
  it("loads a file and resolves targetRepo against its folder", () => {
    const nested = path.join(dir, "nested");
    mkdirSync(nested);
    const file = path.join(nested, "cfg.json");
    writeFileSync(file, JSON.stringify({ targetRepo: "../targets/app", shiftHours: 2 }));
    const config = loadConfig(file);
    expect(config.targetRepo).toBe(path.join(dir, "targets", "app"));
    expect(config.shiftHours).toBe(2);
  });

  it("explains a missing file", () => {
    const file = path.join(dir, "missing.json");
    expect(() => loadConfig(file)).toThrow(ConfigError);
    expect(() => loadConfig(file)).toThrow(/file not found; copy the example night-watch\.config\.json/);
  });

  it("explains invalid JSON", () => {
    const file = path.join(dir, "bad.json");
    writeFileSync(file, "{ not json");
    expect(() => loadConfig(file)).toThrow(/not valid JSON/);
  });

  it("reports validation problems with the file name", () => {
    const file = path.join(dir, "invalid.json");
    writeFileSync(file, JSON.stringify({ shiftHours: -2 }));
    expect(() => loadConfig(file)).toThrow(/invalid\.json/);
    expect(() => loadConfig(file)).toThrow(/shiftHours: must be a number >= 0\.01, got -2/);
  });

  it("rethrows read errors that are not a missing file", () => {
    expect(() => loadConfig(dir)).toThrow(/EISDIR/);
  });

  it("reads night-watch.config.json from the working directory by default", () => {
    const previous = process.cwd();
    writeFileSync(path.join(dir, "night-watch.config.json"), JSON.stringify({ targetRepo: "t" }));
    process.chdir(dir);
    try {
      expect(loadConfig().targetRepo).toBe(path.join(dir, "t"));
    } finally {
      process.chdir(previous);
    }
  });

  it("reads the file named by NIGHT_WATCH_CONFIG when loading with no argument", () => {
    const previousDir = process.cwd();
    const previousEnv = process.env.NIGHT_WATCH_CONFIG;
    writeFileSync(path.join(dir, "night-watch.config.json"), JSON.stringify({ targetRepo: "default" }));
    writeFileSync(path.join(dir, "night-watch.local.json"), JSON.stringify({ targetRepo: "local" }));
    process.chdir(dir);
    process.env.NIGHT_WATCH_CONFIG = "night-watch.local.json";
    try {
      expect(loadConfig().targetRepo).toBe(path.join(dir, "local"));
    } finally {
      process.chdir(previousDir);
      if (previousEnv === undefined) {
        delete process.env.NIGHT_WATCH_CONFIG;
      } else {
        process.env.NIGHT_WATCH_CONFIG = previousEnv;
      }
    }
  });

  it("accepts the example config shipped at the repo root", () => {
    const config = loadConfig(path.resolve("night-watch.config.json"));
    expect(config.models).toEqual(DEFAULT_MODELS);
    expect(config).toMatchObject(DEFAULT_SETTINGS);
    expect(config.commands).toEqual(DEFAULT_COMMANDS);
    expect(config.sandbox.extraCaCertPath).toBeUndefined();
  });
});
