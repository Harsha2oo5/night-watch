// Retrying provider: wraps a registered model provider so every call an agent makes goes through
// callModel (retry on 429 and 503, backoff, the agent's fallback model, the job's call budget).
// A call that stays rate-limited or busy does not throw: the agent gets a valid "nothing done"
// answer and the job is marked unfinished, so the run goes on and a later run retries the job.
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { AGENT_NAMES, type AgentName } from "./config.js";
import type { LogEvent } from "./log.js";
import { callModel, type CallableModel, type ModelCallOptions, type ModelChoice } from "./modelCall.js";
import type { AgentProviders, JobCallCounter } from "./runtime.js";

/** What a caller may tune about the retries (tests use it for a fake clock). */
export type CallSettings = Omit<ModelCallOptions, "budget" | "agent" | "job" | "logger">;

export interface RetryingDeps {
  providersFor(agent: AgentName): AgentProviders;
  budgetFor(jobId: string): JobCallCounter;
  /** Why a job was left unfinished, by job id. The provider adds to it. */
  unfinished: Map<string, string>;
  logger?: { log(event: LogEvent): void };
  callOptions?: CallSettings;
  /** Called before every attempt on a model, retries included. */
  onAttempt?: () => void;
}

const MAX_UNFINISHED_REASON = 200;
const JOB_ID = /jobId\\*"\s*:\s*\\*"([^"\\]+)/;

/** The agent a request is made for: its spec id is the agent name, optionally behind a prefix (`night-watch-reviewer`). */
export function agentOf(request: ModelRequest): AgentName | undefined {
  const id = request.agent.id;
  return AGENT_NAMES.find((name) => id === name || id.endsWith(`-${name}`));
}

/** The first job id in the user messages of a request, whether the JSON around it is escaped or not. */
export function jobIdOf(request: ModelRequest): string | undefined {
  const prompt = request.messages
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
    .join("\n");
  return JOB_ID.exec(prompt)?.[1];
}

const UNFINISHED_ANSWERS: Readonly<Record<AgentName, (reason: string) => Record<string, unknown>>> = {
  upgrader: (reason) => ({ branch: "", changelogSummary: reason, breakingFlags: [] }),
  reviewer: (reason) => ({ verdict: "review", reason, risk: "high" }),
  reporter: (reason) => ({ reportPath: "", notes: reason }),
};

/** A schema-valid answer that says nothing was done, so the agent step ends without an error. */
function unfinishedResponse(agent: AgentName | undefined, reason: string): ModelResponse {
  const answer = agent === undefined ? { unfinished: true, reason } : UNFINISHED_ANSWERS[agent](reason);
  return { content: JSON.stringify(answer) };
}

type Model = CallableModel<ModelRequest, ModelResponse>;

/** The model as `callModel` calls it: every attempt is reported to `onAttempt` first. */
function counted(model: Model | undefined, onAttempt: (() => void) | undefined): Model | undefined {
  if (model === undefined || onAttempt === undefined) {
    return model;
  }
  return {
    id: model.id,
    generate: (request) => {
      onAttempt();
      return model.generate(request);
    },
  };
}

/** The agent's own primary and fallback when the wrapped model is its primary; else the wrapped model alone. */
function choiceFor(inner: ModelProvider, agent: AgentName | undefined, deps: RetryingDeps): ModelChoice<ModelRequest, ModelResponse> {
  const providers = agent === undefined ? undefined : deps.providersFor(agent);
  const own = providers?.primary?.id === inner.id ? providers : { primary: inner, fallback: undefined };
  return { primary: counted(own.primary, deps.onAttempt), fallback: counted(own.fallback, deps.onAttempt) };
}

/** A function member is bound to the provider it came from; any other value is passed on as it is. */
function forwardMember(target: ModelProvider, value: unknown): unknown {
  return typeof value === "function" ? (...args: unknown[]): unknown => Reflect.apply(value, target, args) : value;
}

/**
 * Every member of `inner`, own or inherited (symbol keys too), except `generate`, `stream` and the constructor. A plain
 * object copies them: a Proxy over a frozen provider may not hide or replace its non-configurable members.
 */
function forwardedMembers(inner: ModelProvider): Record<string | symbol, unknown> {
  const members: Record<string | symbol, unknown> = {};
  for (let owner: object | null = inner; owner !== null && owner !== Object.prototype; owner = Object.getPrototypeOf(owner) as object | null) {
    for (const key of Reflect.ownKeys(owner)) {
      if (key === "generate" || key === "stream" || key === "constructor" || key in members) {
        continue;
      }
      members[key] = forwardMember(inner, Reflect.get(inner, key, inner));
    }
  }
  return members;
}

/** Wraps `inner`: a new provider with its members, a retrying `generate` and no `stream` (which would skip the retries). */
export function withRetries(inner: ModelProvider, deps: RetryingDeps): ModelProvider {
  const generate = async (request: ModelRequest): Promise<ModelResponse> => {
    const agent = agentOf(request);
    // The reporter's input lists every job: only the upgrader and the reviewer work on one job.
    const job = agent === undefined || agent === "reporter" ? undefined : jobIdOf(request);
    const earlier = job === undefined ? undefined : deps.unfinished.get(job);
    if (earlier !== undefined) {
      return unfinishedResponse(agent, earlier);
    }
    const result = await callModel(request, choiceFor(inner, agent, deps), {
      ...deps.callOptions,
      budget: deps.budgetFor(job ?? agent ?? inner.id),
      agent: agent ?? "model",
      job,
      logger: deps.logger,
    });
    if (result.status === "ok") {
      return result.response;
    }
    if (result.status === "error") {
      throw new Error(result.reason);
    }
    const reason = result.reason.slice(0, MAX_UNFINISHED_REASON);
    if (job !== undefined) {
      deps.unfinished.set(job, reason);
    }
    deps.logger?.log({ event: "ERROR", agent: agent ?? "model", job, step: "model call", outcome: "UNFINISHED", message: reason });
    return unfinishedResponse(agent, reason);
  };

  return { ...forwardedMembers(inner), generate } as ModelProvider;
}
