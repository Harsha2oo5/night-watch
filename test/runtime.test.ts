import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, type ModelProvider } from "@future-agi/omega-core";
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
