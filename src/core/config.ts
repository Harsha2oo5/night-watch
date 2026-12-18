// Night Watch configuration: types and defaults. Loading and validation follow below.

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
  models: Record<AgentName, AgentModels>;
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
} as const;
