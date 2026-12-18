import { describe, expect, it } from "vitest";
import { classifyJump, compareParsed, parseVersion } from "../src/tools/semver.js";

function order(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left === undefined || right === undefined) {
    throw new Error(`test versions must parse: ${a}, ${b}`);
  }
  return compareParsed(left, right);
}

describe("parseVersion", () => {
  it("reads major, minor and patch", () => {
    expect(parseVersion("4.17.21")).toEqual({ major: 4, minor: 17, patch: 21, prerelease: [] });
  });

  it("accepts a leading v, surrounding space, prerelease and build metadata", () => {
    expect(parseVersion(" v1.2.3-beta.1+build.5 ")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ["beta", "1"],
    });
  });

  it.each(["", "1", "1.2", "1.2.3.4", "latest", "linked", "^1.2.3", "1.2.x", "1.2.3-", "99999999999999999999.0.0"])(
    "rejects %j",
    (text) => {
      expect(parseVersion(text)).toBeUndefined();
    },
  );
});

describe("compareParsed", () => {
  it("orders by major, then minor, then patch", () => {
    expect(order("2.0.0", "1.9.9")).toBe(1);
    expect(order("1.2.0", "1.10.0")).toBe(-1);
    expect(order("1.0.2", "1.0.10")).toBe(-1);
    expect(order("1.2.3", "1.2.3")).toBe(0);
  });

  it("ignores build metadata", () => {
    expect(order("1.2.3+a", "1.2.3+b")).toBe(0);
  });

  it("puts a prerelease before its release", () => {
    expect(order("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(order("1.0.0", "1.0.0-rc.1")).toBe(1);
  });

  it("orders prerelease identifiers by the semver rules", () => {
    expect(order("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(order("1.0.0-alpha.2", "1.0.0-alpha.10")).toBe(-1);
    expect(order("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    expect(order("1.0.0-beta", "1.0.0-alpha")).toBe(1);
    expect(order("1.0.0-beta.2", "1.0.0-beta.2")).toBe(0);
  });
});

describe("classifyJump", () => {
  it("names a patch jump", () => {
    expect(classifyJump("4.17.15", "4.17.21")).toBe("patch");
  });

  it("names a minor jump, even when the patch part drops", () => {
    expect(classifyJump("5.4.5", "5.9.3")).toBe("minor");
    expect(classifyJump("1.2.9", "1.3.0")).toBe("minor");
  });

  it("names a major jump, even when the lower parts drop", () => {
    expect(classifyJump("4.17.1", "5.1.0")).toBe("major");
    expect(classifyJump("1.9.9", "2.0.0")).toBe("major");
  });

  it("uses the parts as they are for 0.x versions", () => {
    expect(classifyJump("0.1.0", "0.2.0")).toBe("minor");
    expect(classifyJump("0.9.0", "1.0.0")).toBe("major");
  });

  it("handles a prerelease target", () => {
    expect(classifyJump("1.0.0", "2.0.0-beta.1")).toBe("major");
    expect(classifyJump("1.0.0-rc.1", "1.0.0")).toBe("patch");
  });

  it("returns undefined when there is nothing newer to upgrade to", () => {
    expect(classifyJump("1.2.3", "1.2.3")).toBeUndefined();
    expect(classifyJump("2.0.0", "1.9.9")).toBeUndefined();
    expect(classifyJump("1.0.0", "1.0.0-rc.1")).toBeUndefined();
  });

  it("returns undefined for versions it cannot parse", () => {
    expect(classifyJump("", "1.0.0")).toBeUndefined();
    expect(classifyJump("1.0.0", "linked")).toBeUndefined();
  });
});
