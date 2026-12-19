import { describe, expect, it } from "vitest";
import {
  callModel,
  retryDelayOf,
  statusOf,
  waitBeforeRetry,
  type CallableModel,
  type Clock,
} from "../src/core/modelCall.js";
import type { LogEvent } from "../src/core/log.js";
import { createCallCounter } from "../src/core/runtime.js";

class HttpError extends Error {
  constructor(
    readonly status: number,
    message = `Model provider x failed: ${status} body`,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    Object.assign(this, extra);
  }
}

type Step = string | Error;

/** A provider that plays back `steps`: a string answers, an Error is thrown. */
function fakeModel(id: string, steps: Step[]): CallableModel<string, string> & { calls: number } {
  const model = {
    id,
    calls: 0,
    generate(): Promise<string> {
      const step = steps[Math.min(model.calls, steps.length - 1)];
      model.calls += 1;
      return step instanceof Error ? Promise.reject(step) : Promise.resolve(step ?? "");
    },
  };
  return model;
}

function fakeClock(): Clock & { waits: number[]; time: number } {
  const clock = {
    time: 1_000_000,
    waits: [] as number[],
    now: () => clock.time,
    sleep(ms: number): Promise<void> {
      clock.waits.push(ms);
      clock.time += ms;
      return Promise.resolve();
    },
  };
  return clock;
}

function setup() {
  const clock = fakeClock();
  const events: LogEvent[] = [];
  const options = { clock, random: () => 0, logger: { log: (e: LogEvent) => events.push(e) } };
  return { clock, events, options };
}

describe("callModel", () => {
  it("returns the answer on the first try", async () => {
    const { options, clock, events } = setup();
    const primary = fakeModel("groq:a", ["hello"]);
    const result = await callModel("req", { primary }, options);
    expect(result).toEqual({ status: "ok", response: "hello", modelId: "groq:a", attempts: 1 });
    expect(clock.waits).toEqual([]);
    expect(events).toEqual([]);
  });

  it("retries a 429, logs RATE-LIMITED, then succeeds", async () => {
    const { options, clock, events } = setup();
    const primary = fakeModel("groq:a", [new HttpError(429), "ok"]);
    const result = await callModel("req", { primary }, { ...options, agent: "reviewer", job: "lodash@4.17.21" });
    expect(result).toMatchObject({ status: "ok", attempts: 2 });
    expect(clock.waits).toEqual([2000]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ agent: "reviewer", job: "lodash@4.17.21", outcome: "RATE-LIMITED (429)", durationMs: 2000 });
  });

  it("honours Google's retryDelay and the retry-after header", async () => {
    const { options, clock } = setup();
    const google = new HttpError(429, 'quota {"retryDelay": "34s"}');
    const header = new HttpError(429, "slow down", { headers: { "retry-after": "12" } });
    const primary = fakeModel("gemini:g", [google, header, "ok"]);
    await callModel("req", { primary }, options);
    expect(clock.waits).toEqual([34_000, 12_000]);
  });

  it("waits the 23.9625 s Groq asked for before the retry", async () => {
    const { options, clock } = setup();
    const groq = new HttpError(429, 'Rate limit reached ... Please try again in 23.9625s. Need more tokens?');
    const primary = fakeModel("groq:a", [groq, "ok"]);
    await callModel("req", { primary }, options);
    expect(clock.waits).toEqual([23_963]);
  });

  it("returns a short, redacted reason for an error that is not retried", async () => {
    const { options } = setup();
    const body = `denied for organization \`org_01abcdefghijklmnop\` api_key=sk-abcdefghijklmnop1234 ${"x".repeat(600)}`;
    const primary = fakeModel("groq:a", [new HttpError(400, body)]);
    const result = await callModel("req", { primary }, options);
    expect(result.status).toBe("error");
    const reason = result.status === "error" ? result.reason : "";
    expect(reason.length).toBeLessThanOrEqual(200);
    expect(reason).not.toContain("org_01");
    expect(reason).not.toContain("sk-abc");
  });

  it("logs MODEL BUSY for a 503 and doubles the wait each time", async () => {
    const { options, clock, events } = setup();
    const primary = fakeModel("groq:a", [new HttpError(503), new HttpError(503), "ok"]);
    await callModel("req", { primary }, options);
    expect(clock.waits).toEqual([2000, 4000]);
    expect(events.map((e) => e.outcome)).toEqual(["MODEL BUSY (503)", "MODEL BUSY (503)"]);
  });

  it("never waits longer than the cap", async () => {
    const { options, clock } = setup();
    const primary = fakeModel("groq:a", [new HttpError(503)]);
    const result = await callModel("req", { primary }, { ...options, maxAttemptsPerModel: 6, maxDelayMs: 5000, totalBudgetMs: 10 ** 9 });
    expect(result.status).toBe("unfinished");
    expect(clock.waits).toEqual([2000, 4000, 5000, 5000, 5000]);
  });

  it("caps an oversized retry-after at the maximum wait", () => {
    expect(waitBeforeRetry(1, 900_000, { baseDelayMs: 2000, maxDelayMs: 300_000, random: () => 0.99 })).toBe(300_000);
  });

  it("adds jitter on top of the backoff", () => {
    expect(waitBeforeRetry(2, undefined, { baseDelayMs: 2000, maxDelayMs: 300_000, random: () => 0.5 })).toBe(4200);
  });

  it("falls back after three failed attempts on the primary", async () => {
    const { options, clock } = setup();
    const primary = fakeModel("groq:a", [new HttpError(429)]);
    const fallback = fakeModel("gemini:g", ["from fallback"]);
    const result = await callModel("req", { primary, fallback }, options);
    expect(result).toEqual({ status: "ok", response: "from fallback", modelId: "gemini:g", attempts: 1 });
    expect(primary.calls).toBe(3);
    expect(clock.waits).toEqual([2000, 4000]);
  });

  it("is unfinished, not failed, when both models stay unavailable", async () => {
    const { options } = setup();
    const primary = fakeModel("groq:a", [new HttpError(429)]);
    const fallback = fakeModel("gemini:g", [new HttpError(503)]);
    const result = await callModel("req", { primary, fallback }, options);
    expect(result.status).toBe("unfinished");
    expect(result).toMatchObject({ reason: expect.stringContaining("gemini:g") as string });
    expect(primary.calls + fallback.calls).toBe(6);
  });

  it("is unfinished when the total wait budget would be exceeded", async () => {
    const { options, clock } = setup();
    const primary = fakeModel("groq:a", [new HttpError(429, "x", { retryAfterMs: 60_000 })]);
    const result = await callModel("req", { primary }, { ...options, totalBudgetMs: 90_000 });
    expect(result.status).toBe("unfinished");
    expect(clock.waits).toEqual([60_000]);
    expect(primary.calls).toBe(2);
  });

  it("is unfinished when the budget is spent before the next attempt", async () => {
    const { options, clock } = setup();
    const primary = fakeModel("groq:a", [new HttpError(503)]);
    const fallback = fakeModel("gemini:g", ["late"]);
    const result = await callModel("req", { primary, fallback }, { ...options, totalBudgetMs: 6000 });
    expect(result.status).toBe("unfinished");
    expect(fallback.calls).toBe(0);
    expect(clock.time - 1_000_000).toBeLessThanOrEqual(6000);
  });

  it("does not retry other errors, and redacts the message", async () => {
    const { options, clock } = setup();
    const primary = fakeModel("groq:a", [new HttpError(401, "Model provider failed: 401 api_key=abc123secret")]);
    const fallback = fakeModel("gemini:g", ["unused"]);
    const result = await callModel("req", { primary, fallback }, options);
    expect(result).toMatchObject({ status: "error", modelId: "groq:a" });
    expect(JSON.stringify(result)).not.toContain("abc123secret");
    expect(primary.calls).toBe(1);
    expect(fallback.calls).toBe(0);
    expect(clock.waits).toEqual([]);
  });

  it("treats an error with no status as a non-retryable error", async () => {
    const { options } = setup();
    const result = await callModel("req", { primary: fakeModel("groq:a", [new Error("socket hang up")]) }, options);
    expect(result).toMatchObject({ status: "error", reason: "socket hang up" });
  });

  it("is unfinished when no provider is available", async () => {
    const result = await callModel("req", {}, setup().options);
    expect(result.status).toBe("unfinished");
  });

  it("refuses a call past the per-job limit without calling a model", async () => {
    const { options } = setup();
    const primary = fakeModel("groq:a", ["ok"]);
    const budget = createCallCounter(2);
    const run = () => callModel("req", { primary }, { ...options, budget });
    expect((await run()).status).toBe("ok");
    expect((await run()).status).toBe("ok");
    const third = await run();
    expect(third).toEqual({ status: "error", reason: "model call limit reached (2 per job)" });
    expect(primary.calls).toBe(2);
  });

  it("retries do not use up the job's call budget", async () => {
    const { options } = setup();
    const budget = createCallCounter(1);
    const primary = fakeModel("groq:a", [new HttpError(429), new HttpError(429), "ok"]);
    expect((await callModel("req", { primary }, { ...options, budget })).status).toBe("ok");
    expect(budget.used).toBe(1);
  });

  it("works with the real clock when nothing needs a wait", async () => {
    const result = await callModel("req", { primary: fakeModel("groq:a", ["ok"]) });
    expect(result.status).toBe("ok");
  });
});

describe("statusOf", () => {
  it("reads status, statusCode, response.status and the message", () => {
    expect(statusOf({ status: 429 })).toBe(429);
    expect(statusOf({ statusCode: 503 })).toBe(503);
    expect(statusOf({ response: { status: 400 } })).toBe(400);
    expect(statusOf(new Error("Model provider groq failed: 503 overloaded"))).toBe(503);
    expect(statusOf("HTTP 429")).toBe(429);
    expect(statusOf(new Error("boom"))).toBeUndefined();
  });
});

describe("retryDelayOf", () => {
  const now = Date.parse("2026-12-18T00:00:00Z");

  it("prefers retryAfterMs", () => {
    expect(retryDelayOf({ retryAfterMs: 1500, headers: { "retry-after": "9" } }, now)).toBe(1500);
  });

  it("reads retry-after from a Headers object, in seconds or as a date", () => {
    expect(retryDelayOf({ headers: new Headers({ "retry-after": "7" }) }, now)).toBe(7000);
    expect(retryDelayOf({ response: { headers: { "retry-after": "Fri, 18 Dec 2026 00:00:30 GMT" } } }, now)).toBe(30_000);
    expect(retryDelayOf({ headers: { "retry-after": "garbage" } }, now)).toBeUndefined();
  });

  it("reads Google's delay from the message in seconds or milliseconds", () => {
    expect(retryDelayOf(new Error('{"retryDelay":"2.5s"}'), now)).toBe(2500);
    expect(retryDelayOf(new Error("Please retry in 250ms"), now)).toBe(250);
    expect(retryDelayOf(new Error("nothing here"), now)).toBeUndefined();
  });

  it("reads Groq's \"Please try again in\" hint in seconds, milliseconds or minutes and seconds", () => {
    const groq =
      '429 {"error":{"message":"Rate limit reached for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Used 7000, Requested 2000. Please try again in 23.9625s. Need more tokens?"}}';
    expect(retryDelayOf(new Error(groq), now)).toBe(23_963);
    expect(retryDelayOf(new Error("Please try again in 250ms."), now)).toBe(250);
    expect(retryDelayOf(new Error("Please try again in 7m12.5s."), now)).toBe(432_500);
    expect(retryDelayOf(new Error("Please try again later"), now)).toBeUndefined();
  });

  it("ignores a header that is not a string", () => {
    expect(retryDelayOf({ headers: { "retry-after": 5 } }, now)).toBeUndefined();
    expect(retryDelayOf({ headers: { get: () => 5 } }, now)).toBeUndefined();
  });
});
