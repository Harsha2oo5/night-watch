// Night Watch configuration: types, defaults, validation and loading.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

/** The agents that call a model. Scout and Tester are plain code and need none. */
export const AGENT_NAMES = ["upgrader", "reviewer", "reporter"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];

/** A model id is a plain `provider:model` string, so switching models is a config edit. */
export interface AgentModels {
  model: string;
  fallback: string;
}

export interface CommandsConfig {
  install: string;
  build: string;
  test: string;
}

export interface SandboxConfig {
  /**
   * Absolute path of a PEM file with an extra trusted root certificate, for networks where
   * an antivirus or proxy re-signs HTTPS traffic. Unset by default.
   */
  extraCaCertPath?: string;
}

export interface NightWatchConfig {
  /** Absolute path of the target repository. */
  targetRepo: string;
  commands: CommandsConfig;
  shiftHours: number;
  scanEveryMinutes: number;
  pauseBetweenJobsSeconds: number;
  maxJobsPerRun: number;
  maxModelCallsPerJob: number;
  retryFlakyOnce: boolean;
  /** How long the test step may run before its container is killed. */
  testTimeoutMinutes: number;
  models: Record<AgentName, AgentModels>;
  sandbox: SandboxConfig;
}

export const DEFAULT_FALLBACK_MODEL = "gemini:gemini-3.6-flash";

export const DEFAULT_COMMANDS: Readonly<CommandsConfig> = {
  install: "npm ci",
  build: "npm run build --if-present",
  test: "npm test",
};

export const DEFAULT_MODELS: Readonly<Record<AgentName, Readonly<AgentModels>>> = {
  upgrader: { model: "groq:openai/gpt-oss-20b", fallback: DEFAULT_FALLBACK_MODEL },
  reviewer: { model: "groq:openai/gpt-oss-120b", fallback: DEFAULT_FALLBACK_MODEL },
  reporter: { model: "groq:openai/gpt-oss-120b", fallback: DEFAULT_FALLBACK_MODEL },
};

export const DEFAULT_SETTINGS = {
  shiftHours: 7,
  scanEveryMinutes: 60,
  pauseBetweenJobsSeconds: 30,
  maxJobsPerRun: 15,
  maxModelCallsPerJob: 6,
  retryFlakyOnce: true,
  testTimeoutMinutes: 30,
} as const;

export const DEFAULT_CONFIG_FILE = "night-watch.config.json";

/** Environment variable that names the config file to use instead of the default. */
export const CONFIG_PATH_ENV = "NIGHT_WATCH_CONFIG";

/**
 * The config file to load: `NIGHT_WATCH_CONFIG` when set and not blank, else `night-watch.config.json`.
 * A relative path resolves from the current working directory.
 */
export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[CONFIG_PATH_ENV]?.trim();
  return path.resolve(configured ? configured : DEFAULT_CONFIG_FILE);
}

/** Thrown for a missing, unreadable or invalid config file. `problems` lists every issue found. */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(source: string, problems: readonly string[]) {
    super(`Invalid config ${source}:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

type JsonObject = Record<string, unknown>;

const MODEL_ID = /^[A-Za-z][\w-]*:\S+$/;

const TOP_LEVEL_KEYS = [
  "targetRepo",
  "commands",
  "models",
  "sandbox",
  ...Object.keys(DEFAULT_SETTINGS),
];

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  return JSON.stringify(value) ?? String(value);
}

function rejectUnknownKeys(
  obj: JsonObject,
  allowed: readonly string[],
  prefix: string,
  problems: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      problems.push(`${prefix}${key}: unknown setting (allowed: ${allowed.join(", ")})`);
    }
  }
}

/** Returns the object at `value`, or an empty one (with a problem noted) when it is not an object. */
function readSection(value: unknown, name: string, problems: string[]): JsonObject {
  if (value === undefined) {
    return {};
  }
  if (!isObject(value)) {
    problems.push(`${name}: must be an object, got ${describe(value)}`);
    return {};
  }
  return value;
}

function readString(
  obj: JsonObject,
  key: string,
  label: string,
  fallback: string,
  problems: string[],
): string {
  const value = obj[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string" || value.trim() === "") {
    problems.push(`${label}: must be a non-empty string, got ${describe(value)}`);
    return fallback;
  }
  return value.trim();
}

function readModelId(
  obj: JsonObject,
  key: string,
  label: string,
  fallback: string,
  problems: string[],
): string {
  const value = readString(obj, key, label, fallback, problems);
  if (!MODEL_ID.test(value)) {
    problems.push(`${label}: must look like "provider:model", got ${describe(value)}`);
    return fallback;
  }
  return value;
}

type NumericSetting = Exclude<keyof typeof DEFAULT_SETTINGS, "retryFlakyOnce">;

function readNumber(
  obj: JsonObject,
  key: NumericSetting,
  rules: { min: number; integer: boolean },
  problems: string[],
): number {
  const fallback = DEFAULT_SETTINGS[key];
  const value = obj[key];
  if (value === undefined) {
    return fallback;
  }
  const kind = rules.integer ? "an integer" : "a number";
  const valid =
    typeof value === "number" &&
    Number.isFinite(value) &&
    (!rules.integer || Number.isInteger(value)) &&
    value >= rules.min;
  if (!valid) {
    problems.push(`${key}: must be ${kind} >= ${rules.min}, got ${describe(value)}`);
    return fallback;
  }
  return value;
}

function readBoolean(obj: JsonObject, key: "retryFlakyOnce", problems: string[]): boolean {
  const value = obj[key];
  if (value === undefined) {
    return DEFAULT_SETTINGS[key];
  }
  if (typeof value !== "boolean") {
    problems.push(`${key}: must be true or false, got ${describe(value)}`);
    return DEFAULT_SETTINGS[key];
  }
  return value;
}

function readCommands(raw: unknown, problems: string[]): CommandsConfig {
  const section = readSection(raw, "commands", problems);
  rejectUnknownKeys(section, Object.keys(DEFAULT_COMMANDS), "commands.", problems);
  return {
    install: readString(section, "install", "commands.install", DEFAULT_COMMANDS.install, problems),
    build: readString(section, "build", "commands.build", DEFAULT_COMMANDS.build, problems),
    test: readString(section, "test", "commands.test", DEFAULT_COMMANDS.test, problems),
  };
}

function readAgentModels(raw: unknown, agent: AgentName, problems: string[]): AgentModels {
  const label = `models.${agent}`;
  const section = readSection(raw, label, problems);
  rejectUnknownKeys(section, ["model", "fallback"], `${label}.`, problems);
  const defaults = DEFAULT_MODELS[agent];
  return {
    model: readModelId(section, "model", `${label}.model`, defaults.model, problems),
    fallback: readModelId(section, "fallback", `${label}.fallback`, defaults.fallback, problems),
  };
}

function readModels(raw: unknown, problems: string[]): Record<AgentName, AgentModels> {
  const section = readSection(raw, "models", problems);
  rejectUnknownKeys(section, AGENT_NAMES, "models.", problems);
  return {
    upgrader: readAgentModels(section.upgrader, "upgrader", problems),
    reviewer: readAgentModels(section.reviewer, "reviewer", problems),
    reporter: readAgentModels(section.reporter, "reporter", problems),
  };
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function readSandbox(raw: unknown, baseDir: string, problems: string[]): SandboxConfig {
  const section = readSection(raw, "sandbox", problems);
  rejectUnknownKeys(section, ["extraCaCertPath"], "sandbox.", problems);
  const value = section.extraCaCertPath;
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "string" || value.trim() === "") {
    problems.push(`sandbox.extraCaCertPath: must be a non-empty path string, got ${describe(value)}`);
    return {};
  }
  const resolved = path.resolve(baseDir, value.trim());
  if (!isFile(resolved)) {
    problems.push(`sandbox.extraCaCertPath: file not found: ${resolved}`);
    return {};
  }
  return { extraCaCertPath: resolved };
}

function readTargetRepo(obj: JsonObject, baseDir: string, problems: string[]): string {
  const value = obj.targetRepo;
  if (typeof value !== "string" || value.trim() === "") {
    problems.push(
      value === undefined
        ? "targetRepo: required (path of the Node.js repository to upgrade)"
        : `targetRepo: must be a non-empty path string, got ${describe(value)}`,
    );
    return "";
  }
  return path.resolve(baseDir, value.trim());
}

/**
 * Validates parsed JSON and fills in defaults. Collects every problem before throwing,
 * so one run of the validator shows everything to fix. A relative `targetRepo` or
 * `sandbox.extraCaCertPath` is resolved against `baseDir`.
 */
export function parseConfig(
  raw: unknown,
  baseDir: string = process.cwd(),
  source: string = DEFAULT_CONFIG_FILE,
): NightWatchConfig {
  if (!isObject(raw)) {
    throw new ConfigError(source, [`the file must contain a JSON object, got ${describe(raw)}`]);
  }
  const problems: string[] = [];
  rejectUnknownKeys(raw, TOP_LEVEL_KEYS, "", problems);

  const config: NightWatchConfig = {
    targetRepo: readTargetRepo(raw, baseDir, problems),
    commands: readCommands(raw.commands, problems),
    shiftHours: readNumber(raw, "shiftHours", { min: 0.01, integer: false }, problems),
    scanEveryMinutes: readNumber(raw, "scanEveryMinutes", { min: 1, integer: true }, problems),
    pauseBetweenJobsSeconds: readNumber(
      raw,
      "pauseBetweenJobsSeconds",
      { min: 0, integer: true },
      problems,
    ),
    maxJobsPerRun: readNumber(raw, "maxJobsPerRun", { min: 1, integer: true }, problems),
    maxModelCallsPerJob: readNumber(raw, "maxModelCallsPerJob", { min: 1, integer: true }, problems),
    retryFlakyOnce: readBoolean(raw, "retryFlakyOnce", problems),
    testTimeoutMinutes: readNumber(raw, "testTimeoutMinutes", { min: 1, integer: false }, problems),
    models: readModels(raw.models, problems),
    sandbox: readSandbox(raw.sandbox, baseDir, problems),
  };

  if (problems.length > 0) {
    throw new ConfigError(source, problems);
  }
  return config;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Reads, parses and validates a config file (see `resolveConfigPath` for the default).
 * Relative paths inside it resolve against its folder.
 */
export function loadConfig(file: string = resolveConfigPath()): NightWatchConfig {
  const resolved = path.resolve(file);
  let text: string;
  try {
    text = readFileSync(resolved, "utf8");
  } catch (error) {
    if (isNotFound(error)) {
      throw new ConfigError(resolved, [
        `file not found; copy the example ${DEFAULT_CONFIG_FILE} and edit targetRepo`,
      ]);
    }
    throw error;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(resolved, [`not valid JSON: ${reason}`]);
  }
  return parseConfig(raw, path.dirname(resolved), resolved);
}
