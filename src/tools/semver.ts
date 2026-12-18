// Small semver helper for the Scout: parse a version, compare two, and name the jump
// between them. It covers plain `major.minor.patch[-prerelease][+build]` versions, which
// is all npm reports, so no semver dependency is needed.

export type Jump = "patch" | "minor" | "major";

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  /** Dot-separated prerelease identifiers; empty for a release. */
  prerelease: string[];
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Parses a version string. Returns undefined when it is not a full `x.y.z` version. */
export function parseVersion(text: string): ParsedVersion | undefined {
  const match = VERSION.exec(text.trim());
  if (match === null) {
    return undefined;
  }
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (![major, minor, patch].every(Number.isSafeInteger)) {
    return undefined;
  }
  return { major, minor, patch, prerelease: match[4] === undefined ? [] : match[4].split(".") };
}

function compareIdentifier(a: string, b: string): number {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) {
    return Math.sign(Number(a) - Number(b));
  }
  if (aNumeric !== bNumeric) {
    // Numeric identifiers sort before alphanumeric ones.
    return aNumeric ? -1 : 1;
  }
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) {
    // A release is newer than any prerelease of the same version.
    return Number(a.length === 0) - Number(b.length === 0);
  }
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) {
    const order = compareIdentifier(a[i] ?? "", b[i] ?? "");
    if (order !== 0) {
      return order;
    }
  }
  return Math.sign(a.length - b.length);
}

/** Returns -1, 0 or 1 like a sort comparator. Build metadata is ignored. */
export function compareParsed(a: ParsedVersion, b: ParsedVersion): number {
  const core = Math.sign(a.major - b.major) || Math.sign(a.minor - b.minor) || Math.sign(a.patch - b.patch);
  return core === 0 ? comparePrerelease(a.prerelease, b.prerelease) : core;
}

/**
 * Names the jump from `from` to `to` by the first version part that changes, so
 * 1.2.3 -> 2.0.0 is "major" and 0.1.0 -> 0.2.0 is "minor" (npm's own 0.x caret rules are
 * deliberately not applied). Returns undefined when either version cannot be parsed or
 * `to` is not newer than `from`: there is nothing to upgrade to.
 */
export function classifyJump(from: string, to: string): Jump | undefined {
  const start = parseVersion(from);
  const end = parseVersion(to);
  if (start === undefined || end === undefined || compareParsed(end, start) <= 0) {
    return undefined;
  }
  if (end.major !== start.major) {
    return "major";
  }
  return end.minor === start.minor ? "patch" : "minor";
}
