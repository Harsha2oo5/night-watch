import { describe, expect, it } from "vitest";
import { REDACTED, redact } from "../src/core/redact.js";

// Fake secrets are built at runtime so no key-shaped literal sits in the repo.
const groqKey = "gsk_" + "A1b2".repeat(8);
const googleKey = "AIza" + "Sy-x_".repeat(7);
const openAiKey = "sk-" + "proj".repeat(8);
const sonarToken = "sqp_" + "0123456789".repeat(4);
const githubToken = "ghp_" + "a1".repeat(18);
const bearer = "eyJhbGciOi" + ".payload.signature";

describe("redact token shapes", () => {
  it.each([
    ["Groq", groqKey],
    ["Gemini", googleKey],
    ["sk- style", openAiKey],
    ["SonarQube", sonarToken],
    ["GitHub", githubToken],
  ])("masks a %s key inside a sentence", (_name, secret) => {
    const out = redact(`call failed using ${secret} on retry`);
    expect(out).toBe(`call failed using ${REDACTED} on retry`);
  });

  it("masks Bearer tokens and keeps the word Bearer", () => {
    const out = redact(`sent header Bearer ${bearer} to host`);
    expect(out).toBe(`sent header Bearer ${REDACTED} to host`);
    expect(redact(`bearer ${bearer}`)).not.toContain(bearer);
  });

  it("masks several secrets in one line", () => {
    const out = redact(`${groqKey} and ${googleKey}`);
    expect(out).toBe(`${REDACTED} and ${REDACTED}`);
  });
});

describe("redact assignments", () => {
  it("masks the value of secret-named variables and keeps the name", () => {
    expect(redact("GROQ_API_KEY=abc123")).toBe(`GROQ_API_KEY=${REDACTED}`);
    expect(redact("GEMINI_API_KEY: abc123")).toBe(`GEMINI_API_KEY: ${REDACTED}`);
    expect(redact("SONAR_TOKEN = abc123")).toBe(`SONAR_TOKEN = ${REDACTED}`);
    expect(redact("db_password=hunter2")).toBe(`db_password=${REDACTED}`);
    expect(redact("client_secret=s3")).toBe(`client_secret=${REDACTED}`);
  });

  it("masks quoted values and JSON properties", () => {
    expect(redact(`password: "two words"`)).toBe(`password: ${REDACTED}`);
    expect(redact(`password='two words'`)).toBe(`password=${REDACTED}`);
    expect(redact(`{"apiKey": "abc", "name": "x"}`)).toBe(`{"apiKey": ${REDACTED}, "name": "x"}`);
  });

  it("masks an Authorization header completely", () => {
    const out = redact(`Authorization: Bearer ${bearer}`);
    expect(out).not.toContain(bearer);
    expect(out.startsWith("Authorization: ")).toBe(true);
  });

  it("masks a key value that is not token-shaped", () => {
    expect(redact("API_KEY=plain")).not.toContain("plain");
  });
});

describe("redact leaves ordinary log text alone", () => {
  it.each([
    "2026-12-20T23:04:11Z  TESTER    express@5.1.0  testing  PASS  2m14s",
    "HEARTBEAT idle, next scan 02:00",
    "branch night-watch/lodash-4.17.21 ready",
    "",
  ])("keeps %j", (text) => {
    expect(redact(text)).toBe(text);
  });

  it("is idempotent", () => {
    const once = redact(`GROQ_API_KEY=${groqKey} Bearer ${bearer}`);
    expect(redact(once)).toBe(once);
  });

  it("handles a very long word quickly", () => {
    const long = "a".repeat(200_000);
    const start = Date.now();
    expect(redact(long)).toBe(long);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
