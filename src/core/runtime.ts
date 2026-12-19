// Model runtime: builds the Omega runtime and one provider per configured model id.
// Groq is the primary vendor and Gemini the fallback, each from its own env var. A vendor
// whose key is missing is logged once and left out: the run goes on without it.
import {
  OmegaRuntime,
  ProviderRegistry,
  createProviderFromModel,
  type ModelProvider,
} from "@future-agi/omega-core";
import { AGENT_NAMES, type AgentName, type NightWatchConfig } from "./config.js";
import type { RunLogger } from "./log.js";
import { redact } from "./redact.js";
import { withRetries, type CallSettings } from "./retryingProvider.js";

/** The env var that holds each supported vendor's API key. Only names live here, never values. */
export const PROVIDER_KEY_VARS: Readonly<Record<string, string>> = {
  groq: "GROQ_API_KEY",
  gemini: "GEMINI_API_KEY",
};

export type Env = Readonly<Record<string, string | undefined>>;

/** Counts the model calls one job has made and refuses the call after the limit. */
export interface JobCallCounter {
  readonly limit: number;
  readonly used: number;
  /** Takes one call from the budget. Returns false (and takes nothing) when the limit is reached. */
  tryConsume(): boolean;
}

export function createCallCounter(limit: number): JobCallCounter {
  let used = 0;
  return {
    limit,
    get used(): number {
      return used;
    },
    tryConsume(): boolean {
      if (used >= limit) {
        return false;
      }
      used += 1;
      return true;
    },
  };
}

/** The providers one agent may use. A side is missing when its vendor key is not set. */
export interface AgentProviders {
  primary?: ModelProvider;
  fallback?: ModelProvider;
}

export interface ModelRuntime {
  readonly runtime: OmegaRuntime;
  readonly providers: ProviderRegistry;
  /** Model id → why it can't be used (missing key, unknown vendor, build failure). */
  readonly unavailable: ReadonlyMap<string, string>;
  providersFor(agent: AgentName): AgentProviders;
  /** The call counter of one job, created on first use with `maxModelCallsPerJob` as its limit. */
  budgetFor(jobId: string): JobCallCounter;
  /** Why the model calls of a job were left unfinished (rate-limited or busy), when they were. */
  unfinishedReason(jobId: string): string | undefined;
}

export interface ModelRuntimeOptions {
  config: Pick<NightWatchConfig, "models" | "maxModelCallsPerJob">;
  /** Defaults to `process.env`. */
  env?: Env;
  logger?: Pick<RunLogger, "log">;
  /** Replaceable in tests. Defaults to Omega's `createProviderFromModel`. */
  createProvider?: (modelId: string, options: { apiKey: string }) => ModelProvider;
  /** Retry settings of the model calls, replaceable in tests (a fake clock). */
  callOptions?: CallSettings;
  /** Called for every model call attempt, retries included. */
  onModelCall?: () => void;
}

/** `groq:openai/gpt-oss-120b` → `groq`. */
export function vendorOf(modelId: string): string {
  const separator = modelId.indexOf(":");
  return (separator > 0 ? modelId.slice(0, separator) : modelId).toLowerCase();
}

/** Every distinct model id the config names, in a stable order. */
export function configuredModelIds(models: NightWatchConfig["models"]): string[] {
  const ids = new Set<string>();
  for (const agent of AGENT_NAMES) {
    ids.add(models[agent].model);
    ids.add(models[agent].fallback);
  }
  return [...ids];
}

// Omega's own retry is off: every call goes through the one wrapper in modelCall.ts.
function defaultCreateProvider(modelId: string, options: { apiKey: string }): ModelProvider {
  return createProviderFromModel(modelId, { apiKey: options.apiKey, retry: false });
}

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

interface Registration {
  /** What the agents use: each provider behind the retrying wrapper. */
  providers: ProviderRegistry;
  /** The providers as built, by id: the wrapper calls these. */
  raw: Map<string, ModelProvider>;
  unavailable: Map<string, string>;
  warnedVendors: Set<string>;
  wrap: (provider: ModelProvider) => ModelProvider;
}

function noteMissingKey(vendor: string, keyVar: string, state: Registration, options: ModelRuntimeOptions): void {
  if (state.warnedVendors.has(vendor)) {
    return;
  }
  state.warnedVendors.add(vendor);
  options.logger?.log({
    event: "ERROR",
    agent: "runtime",
    outcome: "provider unavailable",
    message: `${vendor} models are unavailable: ${keyVar} is not set`,
  });
}

function register(modelId: string, state: Registration, options: ModelRuntimeOptions): void {
  const vendor = vendorOf(modelId);
  const keyVar = PROVIDER_KEY_VARS[vendor];
  if (keyVar === undefined) {
    state.unavailable.set(modelId, `unsupported vendor "${vendor}"`);
    return;
  }
  const apiKey = (options.env ?? process.env)[keyVar]?.trim() ?? "";
  if (apiKey === "") {
    state.unavailable.set(modelId, `${keyVar} is not set`);
    noteMissingKey(vendor, keyVar, state, options);
    return;
  }
  try {
    const provider = (options.createProvider ?? defaultCreateProvider)(modelId, { apiKey });
    state.providers.register(state.wrap(provider));
    state.raw.set(provider.id, provider);
  } catch (error) {
    state.unavailable.set(modelId, errorText(error));
  }
}

/** Builds the Omega runtime with a provider for each configured model whose key is present. Never throws for a missing key. */
export function createModelRuntime(options: ModelRuntimeOptions): ModelRuntime {
  const { config } = options;
  const budgets = new Map<string, JobCallCounter>();
  const unfinished = new Map<string, string>();
  const state: Registration = {
    providers: new ProviderRegistry(),
    raw: new Map(),
    unavailable: new Map(),
    warnedVendors: new Set(),
    // Every agent call goes through the one wrapper in modelCall.ts, by way of this provider.
    wrap: (provider) =>
      withRetries(provider, {
        providersFor: (agent) => self.providersFor(agent),
        budgetFor: (jobId) => self.budgetFor(jobId),
        unfinished,
        logger: options.logger,
        callOptions: options.callOptions,
        onAttempt: options.onModelCall,
      }),
  };
  for (const modelId of configuredModelIds(config.models)) {
    register(modelId, state, options);
  }

  const pick = (modelId: string): ModelProvider | undefined => state.raw.get(modelId);

  const self: ModelRuntime = {
    runtime: new OmegaRuntime({ providers: state.providers }),
    providers: state.providers,
    unavailable: state.unavailable,
    providersFor(agent: AgentName): AgentProviders {
      const { model, fallback } = config.models[agent];
      return { primary: pick(model), fallback: pick(fallback) };
    },
    budgetFor(jobId: string): JobCallCounter {
      let counter = budgets.get(jobId);
      if (counter === undefined) {
        counter = createCallCounter(config.maxModelCallsPerJob);
        budgets.set(jobId, counter);
      }
      return counter;
    },
    unfinishedReason: (jobId) => unfinished.get(jobId),
  };
  return self;
}
