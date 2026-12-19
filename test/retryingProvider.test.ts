import { describe, expect, it } from "vitest";
import { createProviderFromModel, type ModelProvider, type ModelRequest, type ModelResponse } from "@future-agi/omega-core";
import { withRetries, type RetryingDeps } from "../src/core/retryingProvider.js";

const JOB = JSON.stringify({ job: { jobId: "lodash@4.17.21", pkg: "lodash" } });

function requestOf(agentId: string, text: string): ModelRequest {
  return { agent: { id: agentId }, messages: [{ role: "user", content: text }], tools: [], modalities: ["text"] } as unknown as ModelRequest;
}

function depsFor(inner: ModelProvider, calls: { count: number }): RetryingDeps {
  return {
    providersFor: () => ({ primary: inner, fallback: undefined }),
    budgetFor: () => ({ used: 0, limit: 100, tryConsume: () => true }),
    unfinished: new Map(),
    callOptions: { clock: { now: () => 0, sleep: () => Promise.resolve() }, random: () => 0 },
    onAttempt: () => {
      calls.count += 1;
    },
  } as unknown as RetryingDeps;
}

describe("withRetries on frozen providers", () => {
  it("wraps a frozen provider with a frozen stream, retries inside generate and has no stream", async () => {
    let generated = 0;
    const inner = Object.freeze({
      id: "frozen:model",
      supports: Object.freeze(["text"]),
      stream: Object.freeze(function stream() {
        throw new Error("stream must not be used");
      }),
      generate(): Promise<ModelResponse> {
        generated += 1;
        return generated === 1
          ? Promise.reject(Object.assign(new Error("429 try again in 1s"), { status: 429 }))
          : Promise.resolve({ content: "answer" });
      },
    }) as unknown as ModelProvider;
    Object.defineProperty(inner, "stream", { value: inner.stream, writable: false, configurable: false });

    const calls = { count: 0 };
    const wrapped = withRetries(inner, depsFor(inner, calls));

    expect(wrapped.id).toBe("frozen:model");
    expect(wrapped.supports).toEqual(["text"]);
    expect(wrapped.stream).toBeUndefined();
    expect("stream" in wrapped).toBe(false);
    const response = await wrapped.generate(requestOf("night-watch-reviewer", JOB));
    expect(response.content).toBe("answer");
    expect(generated).toBe(2);
    expect(calls.count).toBe(2);
  });

  it("wraps a real provider from createProviderFromModel without a network call", () => {
    const inner = createProviderFromModel("groq:openai/gpt-oss-20b", { apiKey: "test" });
    const wrapped = withRetries(inner, depsFor(inner, { count: 0 }));
    expect(wrapped.id).toBe(inner.id);
    expect(typeof wrapped.generate).toBe("function");
    expect(wrapped.generate).not.toBe(inner.generate);
    expect(wrapped.stream).toBeUndefined();
  });
});
