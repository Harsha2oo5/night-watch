// The one wrapper every model call goes through. It retries 429 (rate limited) and 503
// (model busy) with exponential backoff and jitter, tries the fallback model after the primary
// is used up, and gives up as "unfinished" (never "failed") so a later run picks the job up.
import type { LogEvent } from "./log.js";
import { formatDuration } from "./log.js";
import { redact } from "./redact.js";
import type { JobCallCounter } from "./runtime.js";

/** What the wrapper needs from a provider; Omega's `ModelProvider` fits it. */
export interface CallableModel<Req, Res> {
  readonly id: string;
  generate(request: Req): Promise<Res>;
}

export interface ModelChoice<Req, Res> {
  primary?: CallableModel<Req, Res>;
  fallback?: CallableModel<Req, Res>;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface ModelCallOptions {
  /** Attempts on one model before moving to the next. Default 3. */
  maxAttemptsPerModel?: number;
  /** First wait. Default 2 s; it doubles on each retry. */
  baseDelayMs?: number;
  /** Longest single wait. Default 5 minutes. */
  maxDelayMs?: number;
  /** Total time the call may spend waiting before it is left unfinished. Default 20 minutes. */
  totalBudgetMs?: number;
  /** Clock and sleep, replaceable in tests. */
  clock?: Clock;
  /** Returns [0, 1); replaceable in tests. */
  random?: () => number;
  logger?: { log(event: LogEvent): void };
  /** Takes one call per `callModel` use; the call is refused once the job's limit is reached. */
  budget?: JobCallCounter;
  agent?: string;
  job?: string;
}

export type ModelCallResult<Res> =
  | { status: "ok"; response: Res; modelId: string; attempts: number }
  | { status: "unfinished"; reason: string }
  | { status: "error"; reason: string; modelId?: string };

export const DEFAULT_MAX_ATTEMPTS_PER_MODEL = 3;
export const DEFAULT_BASE_DELAY_MS = 2_000;
export const DEFAULT_MAX_DELAY_MS = 5 * 60_000;
export const DEFAULT_TOTAL_BUDGET_MS = 20 * 60_000;
const JITTER_SHARE = 0.1;
const MAX_REASON_LENGTH = 300;

const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
};

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusFromMessage(message: string): number | undefined {
  const match = /(?:failed:|status:?|HTTP)\s*(\d{3})\b/i.exec(message);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/** The HTTP status of a provider error: its `status`, `statusCode`, `response.status`, or the one in its message. */
export function statusOf(error: unknown): number | undefined {
  if (isRecord(error)) {
    for (const candidate of [error.status, error.statusCode, isRecord(error.response) ? error.response.status : undefined]) {
      if (typeof candidate === "number") {
        return candidate;
      }
    }
  }
  return statusFromMessage(messageOf(error));
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (isRecord(headers) && typeof headers.get === "function") {
    const value: unknown = (headers.get as (key: string) => unknown).call(headers, name);
    return typeof value === "string" ? value : undefined;
  }
  if (isRecord(headers)) {
    const value = headers[name];
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

function parseRetryAfterHeader(value: string, now: number): number | undefined {
  const seconds = Number(value);
  if (value.trim() !== "" && Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

// Google writes the wait as `"retryDelay": "34s"` in the error body, or "Please retry in 34.5s".
const GOOGLE_DELAY = /(?:retryDelay\W+|retry in\s+)(\d+(?:\.\d+)?)(ms|s)\b/i;

function parseGoogleDelay(message: string): number | undefined {
  const match = GOOGLE_DELAY.exec(message);
  if (match?.[1] === undefined) {
    return undefined;
  }
  const amount = Number(match[1]);
  return match[2]?.toLowerCase() === "ms" ? amount : amount * 1000;
}

// Groq writes "Please try again in 23.9625s", "in 250ms" or "in 7m12.96s" in the error message.
const GROQ_DELAY = /try again in\s+(?:(\d+)m)?(\d+(?:\.\d+)?)(ms|s)\b/i;

function parseGroqDelay(message: string): number | undefined {
  const match = GROQ_DELAY.exec(message);
  if (match?.[2] === undefined) {
    return undefined;
  }
  const amount = Number(match[2]) * (match[3]?.toLowerCase() === "ms" ? 1 : 1000);
  return Math.ceil(amount + Number(match[1] ?? 0) * 60_000);
}

/** How long the vendor asked us to wait, in ms: `retryAfterMs`, a retry-after header, Google's retryDelay or Groq's "try again in". */
export function retryDelayOf(error: unknown, now: number): number | undefined {
  if (isRecord(error) && typeof error.retryAfterMs === "number" && error.retryAfterMs >= 0) {
    return error.retryAfterMs;
  }
  const headers = isRecord(error) ? (error.headers ?? (isRecord(error.response) ? error.response.headers : undefined)) : undefined;
  const header = headerValue(headers, "retry-after");
  const fromHeader = header === undefined ? undefined : parseRetryAfterHeader(header, now);
  const message = messageOf(error);
  return fromHeader ?? parseGoogleDelay(message) ?? parseGroqDelay(message);
}

const RETRY_LABELS: Readonly<Record<number, string>> = {
  429: "RATE-LIMITED (429)",
  503: "MODEL BUSY (503)",
};

function safeReason(error: unknown): string {
  return redact(messageOf(error)).replaceAll(/\s+/g, " ").slice(0, MAX_REASON_LENGTH);
}

interface Settings {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  totalBudgetMs: number;
  clock: Clock;
  random: () => number;
  startedAt: number;
  options: ModelCallOptions;
}

function settingsFrom(options: ModelCallOptions): Settings {
  const clock = options.clock ?? systemClock;
  return {
    maxAttempts: options.maxAttemptsPerModel ?? DEFAULT_MAX_ATTEMPTS_PER_MODEL,
    baseDelayMs: options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
    maxDelayMs: options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
    totalBudgetMs: options.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS,
    clock,
    random: options.random ?? Math.random,
    startedAt: clock.now(),
    options,
  };
}

/** The wait before retry number `attempt` (1-based): the vendor's ask, else 2 s doubling; plus jitter; never above the cap. */
export function waitBeforeRetry(attempt: number, asked: number | undefined, s: Pick<Settings, "baseDelayMs" | "maxDelayMs" | "random">): number {
  const base = asked ?? s.baseDelayMs * 2 ** (attempt - 1);
  const capped = Math.min(base, s.maxDelayMs);
  return Math.min(s.maxDelayMs, Math.round(capped + capped * JITTER_SHARE * s.random()));
}

type Attempted<Res> =
  | { status: "ok"; response: Res; modelId: string; attempts: number }
  | { status: "error"; reason: string; modelId: string }
  | { status: "unfinished"; reason: string }
  | { status: "exhausted"; reason: string };

function logWait(s: Settings, label: string, modelId: string, attempt: number, waitMs: number): void {
  s.options.logger?.log({
    event: "ERROR",
    agent: s.options.agent ?? "model",
    job: s.options.job,
    step: "model call",
    outcome: label,
    durationMs: waitMs,
    message: `${modelId} attempt ${attempt}/${s.maxAttempts} failed; waiting ${formatDuration(waitMs)} before retrying`,
  });
}

async function tryModel<Req, Res>(
  request: Req,
  model: CallableModel<Req, Res>,
  s: Settings,
): Promise<Attempted<Res>> {
  let lastReason = "";
  for (let attempt = 1; attempt <= s.maxAttempts; attempt += 1) {
    if (s.clock.now() - s.startedAt >= s.totalBudgetMs) {
      return { status: "unfinished", reason: `waited the full ${formatDuration(s.totalBudgetMs)} budget; last error: ${lastReason}` };
    }
    try {
      const response = await model.generate(request);
      return { status: "ok", response, modelId: model.id, attempts: attempt };
    } catch (error) {
      const status = statusOf(error);
      const label = status === undefined ? undefined : RETRY_LABELS[status];
      lastReason = safeReason(error);
      if (label === undefined) {
        return { status: "error", reason: lastReason, modelId: model.id };
      }
      if (attempt === s.maxAttempts) {
        break;
      }
      const waitMs = waitBeforeRetry(attempt, retryDelayOf(error, s.clock.now()), s);
      if (s.clock.now() - s.startedAt + waitMs > s.totalBudgetMs) {
        return { status: "unfinished", reason: `the ${formatDuration(s.totalBudgetMs)} wait budget would be exceeded; last error: ${lastReason}` };
      }
      logWait(s, label, model.id, attempt, waitMs);
      await s.clock.sleep(waitMs);
    }
  }
  return { status: "exhausted", reason: `${model.id}: ${lastReason}` };
}

/**
 * Makes one model call with retries and a fallback. Never throws: a rate-limited or busy model
 * leaves the call `unfinished` (the job is retried in a later run); any other failure is an `error`
 * with its message redacted.
 */
export async function callModel<Req, Res>(
  request: Req,
  models: ModelChoice<Req, Res>,
  options: ModelCallOptions = {},
): Promise<ModelCallResult<Res>> {
  if (options.budget?.tryConsume() === false) {
    return { status: "error", reason: `model call limit reached (${options.budget.limit} per job)` };
  }
  const candidates = [models.primary, models.fallback].filter((m): m is CallableModel<Req, Res> => m !== undefined);
  if (candidates.length === 0) {
    return { status: "unfinished", reason: "no model provider is available (is an API key missing?)" };
  }
  const settings = settingsFrom(options);
  const reasons: string[] = [];
  for (const model of candidates) {
    const outcome = await tryModel(request, model, settings);
    if (outcome.status !== "exhausted") {
      return outcome;
    }
    reasons.push(outcome.reason);
  }
  return { status: "unfinished", reason: `every model is rate-limited or busy (${reasons.join("; ")})` };
}
