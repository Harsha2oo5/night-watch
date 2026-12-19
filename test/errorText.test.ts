import { describe, expect, it } from "vitest";
import { MAX_ERROR_LENGTH, shortError } from "../src/core/errorText.js";

const GROQ_BODY =
  '429 {"error":{"message":"Rate limit reached for model `openai/gpt-oss-120b` in organization `org_01abcdefghijklmnop` service tier `on_demand` ' +
  "on tokens per minute (TPM): Limit 8000, Used 7000, Requested 2000. Please try again in 23.9625s. Need more tokens? " +
  'Upgrade to Dev Tier today at https://console.groq.com/settings/billing","type":"tokens","code":"rate_limit_exceeded"}}';

describe("shortError", () => {
  it("keeps the status and Groq's retry hint, drops the organization id and the rest of a long body", () => {
    const text = shortError(GROQ_BODY);
    expect(text.length).toBeLessThanOrEqual(MAX_ERROR_LENGTH);
    expect(text.startsWith("429 ")).toBe(true);
    expect(text).toContain("Please try again in 23.9625s");
    expect(text).not.toContain("org_01");
    expect(text).not.toContain("billing");
  });

  it("leaves a short message as it is, on one line", () => {
    expect(shortError("scan failed:\n  docker is not running")).toBe("scan failed: docker is not running");
  });

  it("masks an organization id even in a short message", () => {
    expect(shortError("denied for org_abc123XYZ")).toBe("denied for [org id]");
  });

  it("redacts secrets before it cuts", () => {
    const text = shortError(`bad request, api_key=sk-abcdefghijklmnop1234 ${"x".repeat(400)}`);
    expect(text).toContain("api_key=[REDACTED]");
    expect(text).not.toContain("sk-abc");
    expect(text.length).toBeLessThanOrEqual(MAX_ERROR_LENGTH);
  });

  it("ends a long message without a hint in an ellipsis", () => {
    const text = shortError("y".repeat(1000), 50);
    expect(text).toHaveLength(50);
    expect(text.endsWith("…")).toBe(true);
  });

  it("does not repeat a hint that is already in the kept part", () => {
    const text = shortError(`429 Please try again in 5s. ${"z".repeat(400)}`);
    expect(text.match(/try again in/g)).toHaveLength(1);
    expect(text.length).toBeLessThanOrEqual(MAX_ERROR_LENGTH);
  });
});
