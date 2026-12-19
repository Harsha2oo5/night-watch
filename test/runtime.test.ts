import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, type ModelProvider, type ModelRequest, type ModelResponse } from "@future-agi/omega-core";
import { parseConfig } from "../src/core/config.js";
import type { LogEvent } from "../src/core/log.js";
import {
  configuredModelIds,
  createCallCounter,
  createModelRuntime,
  vendorOf,
} from "../src/core/runtime.js";

const config = parseConfig({ targetRepo: "target" }, process.cwd());
const FAKE_KEY = "not-a-real-key";

function recordingLogger(): { events: LogEvent[]; log: (event: LogEvent) => void } {
  const events: LogEvent[] = [];
  return { events, log: (event) => events.push(event) };
}

describe("vendorOf and configuredModelIds", () => {
  it("reads the vendor before the first colon, lower-cased", () => {
    expect(vendorOf("groq:openai/gpt-oss-120b")).toBe("groq");
    expect(vendorOf("Gemini:gemini-3.6-flash")).toBe("gemini");
    expect(vendorOf("echo")).toBe("echo");
  });

  it("lists each configured model once", () => {
    expect(configuredModelIds(config.models)).toEqual([
      "groq:openai/gpt-oss-20b",
      "gemini:gemini-3.6-flash",
      "groq:openai/gpt-oss-120b",
    ]);
  });
});

describe("createCallCounter", () => {
  it("allows exactly `limit` calls, then refuses without counting", () => {
    const counter = createCallCounter(2);
    expect([counter.tryConsume(), counter.tryConsume(), counter.tryConsume()]).toEqual([true, true, false]);
    expect(counter.used).toBe(2);
    expect(counter.limit).toBe(2);
  });
});

describe("createModelRuntime", () => {
  it("registers a provider for every model when both keys are set", () => {
    const models = createModelRuntime({
      config,
      env: { GROQ_API_KEY: FAKE_KEY, GEMINI_API_KEY: FAKE_KEY },
    });
    expect(models.runtime).toBeInstanceOf(OmegaRuntime);
    expect(models.providers.list()).toEqual([
      "groq:openai/gpt-oss-20b",
      "gemini:gemini-3.6-flash",
      "groq:openai/gpt-oss-120b",
    ]);
    expect(models.unavailable.size).toBe(0);
    const reviewer = models.providersFor("reviewer");
    expect(reviewer.primary?.id).toBe("groq:openai/gpt-oss-120b");
    expect(reviewer.fallback?.id).toBe("gemini:gemini-3.6-flash");
  });

  it("leaves Groq out, and logs it once, when GROQ_API_KEY is missing", () => {
    const logger = recordingLogger();
    const models = createModelRuntime({ config, env: { GEMINI_API_KEY: FAKE_KEY }, logger });
    expect(models.providers.list()).toEqual(["gemini:gemini-3.6-flash"]);
    expect(models.unavailable.get("groq:openai/gpt-oss-20b")).toBe("GROQ_API_KEY is not set");
    expect(models.providersFor("upgrader").primary).toBeUndefined();
    expect(models.providersFor("upgrader").fallback?.id).toBe("gemini:gemini-3.6-flash");
    expect(logger.events).toHaveLength(1);
    expect(logger.events[0]?.message).toContain("GROQ_API_KEY");
  });

  it("does not crash with no keys at all, even without a logger", () => {
    const models = createModelRuntime({ config, env: {} });
    expect(models.providers.list()).toEqual([]);
    expect(models.unavailable.size).toBe(3);
    expect(models.providersFor("reporter")).toEqual({ primary: undefined, fallback: undefined });
  });

  it("treats a blank key as missing and never logs a key value", () => {
    const logger = recordingLogger();
    createModelRuntime({ config, env: { GROQ_API_KEY: "   ", GEMINI_API_KEY: FAKE_KEY }, logger });
    expect(logger.events).toHaveLength(1);
    expect(JSON.stringify(logger.events)).not.toContain(FAKE_KEY);
  });

  it("marks an unsupported vendor unavailable", () => {
    const custom = parseConfig(
      { targetRepo: "t", models: { reviewer: { model: "mystery:m1", fallback: "gemini:g" } } },
      process.cwd(),
    );
    const models = createModelRuntime({ config: custom, env: { GROQ_API_KEY: FAKE_KEY, GEMINI_API_KEY: FAKE_KEY } });
    expect(models.unavailable.get("mystery:m1")).toBe('unsupported vendor "mystery"');
    expect(models.providersFor("reviewer").primary).toBeUndefined();
  });

  it("reports a provider that fails to build, with the message redacted", () => {
    const models = createModelRuntime({
      config,
      env: { GROQ_API_KEY: FAKE_KEY, GEMINI_API_KEY: FAKE_KEY },
      createProvider: (modelId) => {
        if (modelId.startsWith("groq:")) {
          throw new Error("bad setup, api_key=abc123def456");
        }
        return { id: modelId } as ModelProvider;
      },
    });
    expect(models.unavailable.get("groq:openai/gpt-oss-120b")).toBe("bad setup, api_key=[REDACTED]");
    expect(models.providers.list()).toEqual(["gemini:gemini-3.6-flash"]);
  });

  it("records the message of any thrown error", () => {
    const models = createModelRuntime({
      config,
      env: { GROQ_API_KEY: FAKE_KEY, GEMINI_API_KEY: FAKE_KEY },
      createProvider: () => {
        throw Object.assign(new Error("plain failure"), { name: "Plain" });
      },
    });
    expect(models.unavailable.get("gemini:gemini-3.6-flash")).toBe("plain failure");
  });

  it("hands out one counter per job, limited by maxModelCallsPerJob", () => {
    const models = createModelRuntime({ config: { ...config, maxModelCallsPerJob: 2 }, env: {} });
    const first = models.budgetFor("lodash@4.17.21");
    expect(models.budgetFor("lodash@4.17.21")).toBe(first);
    first.tryConsume();
    first.tryConsume();
    expect(first.tryConsume()).toBe(false);
    expect(models.budgetFor("express@5.1.0").tryConsume()).toBe(true);
  });
});

// The exact 429 Groq sent in the first dry run, organization id and all.
const GROQ_429 =
  '429 {"error":{"message":"Rate limit reached for model `openai/gpt-oss-120b` in organization `org_01abcdefghijklmnop` service tier `on_demand` ' +
  "on tokens per minute (TPM): Limit 8000, Used 7000, Requested 2000. Please try again in 23.9625s. Need more tokens?\",\"type\":\"tokens\"}}";

function groq429(): Error {
  return Object.assign(new Error(GROQ_429), { status: 429 });
}

type Step = string | Error;

/** A provider that plays back `steps` (the last one repeats): a string answers, an Error is thrown. */
function scripted(id: string, steps: Step[]): ModelProvider & { calls: number } {
  const provider = {
    id,
    supports: ["text"],
    calls: 0,
    generate(): Promise<ModelResponse> {
      const step = steps[Math.min(provider.calls, steps.length - 1)];
      provider.calls += 1;
      return step instanceof Error ? Promise.reject(step) : Promise.resolve({ content: step ?? "" });
    },
  };
  return provider as unknown as ModelProvider & { calls: number };
}

function requestOf(agentId: string, text: string): ModelRequest {
  return { agent: { id: agentId }, messages: [{ role: "user", content: text }], tools: [], modalities: ["text"] } as unknown as ModelRequest;
}

function fakeClock() {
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

const REVIEW_JOB = JSON.stringify({ job: { jobId: "lodash@4.17.21", pkg: "lodash" } });

function retryingRuntime(plan: Record<string, Step[]>, onModelCall?: () => void) {
  const clock = fakeClock();
  const logger = recordingLogger();
  const providers = new Map<string, ReturnType<typeof scripted>>();
  const models = createModelRuntime({
    config,
    env: { GROQ_API_KEY: FAKE_KEY, GEMINI_API_KEY: FAKE_KEY },
    logger,
    callOptions: { clock, random: () => 0 },
    onModelCall,
    createProvider: (modelId) => {
      const provider = scripted(modelId, plan[modelId] ?? ["ok"]);
      providers.set(modelId, provider);
      return provider;
    },
  });
  return { models, clock, logger, providers };
}

const PRIMARY = "groq:openai/gpt-oss-120b";
const FALLBACK = "gemini:gemini-3.6-flash";

describe("the providers the agents use", () => {
  it("retries a 429 inside generate and answers", async () => {
    const { models, clock, logger, providers } = retryingRuntime({ [PRIMARY]: [groq429(), "answer"] });
    const provider = models.providers.get(PRIMARY);
    const response = await provider.generate(requestOf("night-watch-reviewer", REVIEW_JOB));
    expect(response.content).toBe("answer");
    expect(providers.get(PRIMARY)?.calls).toBe(2);
    expect(clock.waits).toEqual([23_963]);
    expect(logger.events).toHaveLength(1);
    expect(logger.events[0]).toMatchObject({ agent: "reviewer", job: "lodash@4.17.21", outcome: "RATE-LIMITED (429)" });
    expect(provider.stream).toBeUndefined();
  });

  it("reports every attempt, retries and the fallback included", async () => {
    let attempts = 0;
    const { models } = retryingRuntime({ [PRIMARY]: [groq429()], [FALLBACK]: ["from the fallback"] }, () => {
      attempts += 1;
    });
    await models.providers.get(PRIMARY).generate(requestOf("night-watch-reviewer", REVIEW_JOB));
    expect(attempts).toBe(4);
  });

  it("moves to the agent's fallback model when the primary stays rate-limited", async () => {
    const { models, providers } = retryingRuntime({ [PRIMARY]: [groq429()], [FALLBACK]: ["from the fallback"] });
    const response = await models.providers.get(PRIMARY).generate(requestOf("night-watch-reviewer", REVIEW_JOB));
    expect(response.content).toBe("from the fallback");
    expect(providers.get(PRIMARY)?.calls).toBe(3);
    expect(providers.get(FALLBACK)?.calls).toBe(1);
  });

  it("leaves the job unfinished, without throwing, when both models stay rate-limited", async () => {
    const { models, logger, providers } = retryingRuntime({ [PRIMARY]: [groq429()], [FALLBACK]: [groq429()] });
    const provider = models.providers.get(PRIMARY);
    const response = await provider.generate(requestOf("night-watch-reviewer", REVIEW_JOB));
    expect(JSON.parse(String(response.content))).toMatchObject({ verdict: "review", risk: "high" });
    expect(models.unfinishedReason("lodash@4.17.21")).toContain("rate-limited");
    expect(logger.events.at(-1)).toMatchObject({ outcome: "UNFINISHED", job: "lodash@4.17.21" });
    expect(providers.get(PRIMARY)?.calls).toBe(3);
    expect(providers.get(FALLBACK)?.calls).toBe(3);

    // The job's later steps do not call the models again.
    await provider.generate(requestOf("night-watch-reviewer", REVIEW_JOB));
    expect(providers.get(PRIMARY)?.calls).toBe(3);
    expect(models.unfinishedReason("express@5.1.0")).toBeUndefined();
  });

  it("answers the reporter with an empty report path, and marks no job, when it stays rate-limited", async () => {
    const { models } = retryingRuntime({ [PRIMARY]: [groq429()], [FALLBACK]: [groq429()] });
    const response = await models.providers.get(PRIMARY).generate(requestOf("night-watch-reporter", REVIEW_JOB));
    expect(JSON.parse(String(response.content))).toMatchObject({ reportPath: "" });
    expect(models.unfinishedReason("lodash@4.17.21")).toBeUndefined();
  });

  it("throws the redacted reason of an error that is not a 429 or 503", async () => {
    const { models } = retryingRuntime({ [PRIMARY]: [Object.assign(new Error("bad request, api_key=sk-abcdefghijklmnop1234"), { status: 400 })] });
    const call = models.providers.get(PRIMARY).generate(requestOf("night-watch-reviewer", REVIEW_JOB));
    await expect(call).rejects.toThrow("bad request, api_key=[REDACTED]");
  });

  it("counts each wrapped call against the job's budget", async () => {
    const { models } = retryingRuntime({});
    const provider = models.providers.get(PRIMARY);
    for (let call = 0; call < 6; call += 1) {
      await provider.generate(requestOf("night-watch-reviewer", REVIEW_JOB));
    }
    expect(models.budgetFor("lodash@4.17.21").used).toBe(6);
    await expect(provider.generate(requestOf("night-watch-reviewer", REVIEW_JOB))).rejects.toThrow("model call limit reached");
  });
});

describe("createModelRuntime with the process environment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads GROQ_API_KEY and GEMINI_API_KEY from process.env", () => {
    vi.stubEnv("GROQ_API_KEY", FAKE_KEY);
    vi.stubEnv("GEMINI_API_KEY", "");
    const models = createModelRuntime({ config });
    expect(models.providers.has("groq:openai/gpt-oss-120b")).toBe(true);
    expect(models.providers.has("gemini:gemini-3.6-flash")).toBe(false);
  });
});
