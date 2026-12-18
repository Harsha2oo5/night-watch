import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAudit, parseJsonObject, parseOutdated } from "../src/tools/scan.js";

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/scan/${name}`, import.meta.url), "utf8");
}

function expectError<T>(result: { ok: boolean; value?: T; error?: string }, pattern: RegExp): void {
  expect(result.ok).toBe(false);
  expect(result.error).toMatch(pattern);
}

describe("parseJsonObject", () => {
  it("rejects empty and whitespace-only output", () => {
    expectError(parseJsonObject("", "npm x"), /npm x produced no output/);
    expectError(parseJsonObject(" \n\t", "npm x"), /no output/);
  });

  it("rejects invalid JSON, with the parser's reason", () => {
    expectError(parseJsonObject("{ not json", "npm x"), /npm x output is not valid JSON: /);
    expectError(parseJsonObject("npm WARN something", "npm x"), /not valid JSON/);
  });

  it("rejects JSON that is not an object", () => {
    expectError(parseJsonObject("[]", "npm x"), /must be a JSON object/);
    expectError(parseJsonObject("null", "npm x"), /must be a JSON object/);
    expectError(parseJsonObject('"text"', "npm x"), /must be a JSON object/);
  });

  it("turns an npm error report into a clear error", () => {
    expectError(parseJsonObject(fixture("audit-error.json"), "npm audit"), /npm audit failed: ENOLOCK: This command requires/);
    expectError(parseJsonObject('{"error":{"summary":"boom"}}', "npm x"), /failed: boom/);
  });

  it("does not mistake a package called error for an npm error", () => {
    const text = '{"error":{"current":"1.0.0","wanted":"1.0.0","latest":"2.0.0"}}';
    expect(parseJsonObject(text, "npm outdated").ok).toBe(true);
  });

  it("accepts an object, even with surrounding whitespace", () => {
    expect(parseJsonObject(' {"a":1}\n', "npm x")).toEqual({ ok: true, value: { a: 1 } });
  });
});

describe("parseOutdated", () => {
  it("reads the recorded npm 10 output", () => {
    const result = parseOutdated(fixture("outdated.json"));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.warnings).toEqual([]);
    expect(result.value.packages.map((p) => p.pkg)).toEqual([
      "axios",
      "dayjs",
      "express",
      "lodash",
      "rimraf",
      "typescript",
      "uuid",
      "vitest",
    ]);
    expect(result.value.packages.find((p) => p.pkg === "express")).toEqual({
      pkg: "express",
      current: "4.17.1",
      wanted: "4.21.2",
      latest: "5.1.0",
    });
  });

  it("keeps a missing current version as undefined", () => {
    const result = parseOutdated(fixture("outdated.json"));
    const rimraf = result.ok ? result.value.packages.find((p) => p.pkg === "rimraf") : undefined;
    expect(rimraf).toEqual({ pkg: "rimraf", current: undefined, wanted: "5.0.10", latest: "6.0.1" });
  });

  it("takes the first usable entry when a package is listed once per location", () => {
    const result = parseOutdated(fixture("outdated-edge.json"));
    const react = result.ok ? result.value.packages.find((p) => p.pkg === "react") : undefined;
    expect(react).toMatchObject({ current: "17.0.2", latest: "19.1.0" });
  });

  it("skips entries with no latest version and says so", () => {
    const result = parseOutdated(fixture("outdated-edge.json"));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.warnings).toEqual([
      'no-latest: npm outdated gave no "latest" version, skipped',
      'broken-entry: npm outdated gave no "latest" version, skipped',
    ]);
  });

  it("treats {} as nothing outdated", () => {
    expect(parseOutdated("{}")).toEqual({ ok: true, value: { packages: [], warnings: [] } });
  });

  it("returns errors for empty output, invalid JSON and npm errors", () => {
    expectError(parseOutdated(""), /npm outdated produced no output/);
    expectError(parseOutdated("<html>502 Bad Gateway</html>"), /not valid JSON/);
    expectError(parseOutdated('{"error":{"code":"ENOTFOUND","summary":"registry unreachable"}}'), /ENOTFOUND/);
  });
});

describe("parseAudit", () => {
  it("reads severity and advisory ids from the recorded report", () => {
    const result = parseAudit(fixture("audit.json"));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.get("lodash")).toEqual({
      severity: "high",
      advisoryIds: ["GHSA-35jh-r3h4-6jhm", "GHSA-p6mc-m468-83gw"],
    });
    expect(result.value.get("axios")).toEqual({ severity: "moderate", advisoryIds: ["GHSA-wf5p-g6vw-rhxx"] });
  });

  it("follows `via` package names to the advisories behind them", () => {
    const result = parseAudit(fixture("audit.json"));
    const express = result.ok ? result.value.get("express") : undefined;
    expect(express).toEqual({
      severity: "high",
      advisoryIds: ["GHSA-9wv6-86v2-598j", "GHSA-qwcr-r2fm-qrc7"],
    });
  });

  it("returns an empty map when nothing is vulnerable", () => {
    const result = parseAudit(fixture("audit-clean.json"));
    expect(result.ok && result.value.size).toBe(0);
  });

  it("accepts a report with no vulnerabilities section (an older or minimal format)", () => {
    const result = parseAudit('{"advisories":{},"metadata":{"vulnerabilities":{"total":0}}}');
    expect(result.ok && result.value.size).toBe(0);
  });

  it("rejects a vulnerabilities section that is not an object", () => {
    expectError(parseAudit('{"vulnerabilities":[]}'), /unexpected `vulnerabilities` section/);
  });

  it("returns errors for empty output, invalid JSON and npm errors", () => {
    expectError(parseAudit(""), /npm audit produced no output/);
    expectError(parseAudit("{"), /not valid JSON/);
    expectError(parseAudit(fixture("audit-error.json")), /ENOLOCK/);
  });

  it("maps info to low and ignores entries without a known severity", () => {
    const text = JSON.stringify({
      vulnerabilities: {
        a: { severity: "INFO", via: [] },
        b: { severity: "weird", via: [] },
        c: "not an object",
        d: { severity: "critical", via: [{ source: 4242, name: "d" }, { title: "no id" }, 7] },
      },
    });
    const result = parseAudit(text);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect([...result.value.keys()]).toEqual(["a", "d"]);
    expect(result.value.get("a")).toEqual({ severity: "low", advisoryIds: [] });
    expect(result.value.get("d")).toEqual({ severity: "critical", advisoryIds: ["4242"] });
  });

  it("sorts advisory ids by code unit, not by locale", () => {
    const text = JSON.stringify({
      vulnerabilities: {
        a: { severity: "high", via: [{ url: "GHSA-bbbb-bbbb-bbbb" }, { url: "GHSA-AAAA-AAAA-AAAA" }, { url: "GHSA-aaaa-aaaa-aaaa" }, { url: "GHSA-bbbb-bbbb-bbbb" }] },
      },
    });
    const result = parseAudit(text);
    expect(result.ok ? result.value.get("a")?.advisoryIds : undefined).toEqual([
      "GHSA-AAAA-AAAA-AAAA",
      "GHSA-aaaa-aaaa-aaaa",
      "GHSA-bbbb-bbbb-bbbb",
    ]);
  });

  it("does not loop on packages that depend on each other", () => {
    const text = JSON.stringify({
      vulnerabilities: {
        a: { severity: "high", via: ["b"] },
        b: { severity: "high", via: ["a", { url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc" }] },
      },
    });
    const result = parseAudit(text);
    const a = result.ok ? result.value.get("a") : undefined;
    expect(a?.advisoryIds).toEqual(["GHSA-aaaa-bbbb-cccc"]);
  });
});
