import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BREAKING_KEYWORDS,
  MAX_NOTES_CHARS,
  filterReleases,
  findBreakingFlags,
  formatReleases,
  parseReleases,
  parseRepoUrl,
  repositoryField,
  tagVersion,
  trimNotes,
  type Release,
} from "../src/tools/changelog.js";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/changelog/${name}`, import.meta.url), "utf8"));
}

function release(tag: string, body = "", extra: Partial<Release> = {}): Release {
  return { tag, name: "", body, draft: false, ...extra };
}

describe("parseRepoUrl", () => {
  it.each([
    ["git+https://github.com/expressjs/express.git", "expressjs", "express"],
    ["git://github.com/lodash/lodash.git", "lodash", "lodash"],
    ["ssh://git@github.com/o/r.git", "o", "r"],
    ["git+ssh://git@github.com/o/r.git", "o", "r"],
    ["git@github.com:o/r.git", "o", "r"],
    ["https://github.com/axios/axios", "axios", "axios"],
    ["https://www.github.com/axios/axios/", "axios", "axios"],
    ["https://github.com/o/r/tree/main/packages/x", "o", "r"],
    ["https://github.com/o/r.git#v1.2.3", "o", "r"],
    ["github:vercel/next.js", "vercel", "next.js"],
    ["vitest-dev/vitest", "vitest-dev", "vitest"],
    ["  o/r.js  ", "o", "r.js"],
  ])("reads %s", (url, owner, repo) => {
    expect(parseRepoUrl(url)).toEqual({ owner, repo });
  });

  it.each([
    "",
    "https://gitlab.com/o/r.git",
    "git+https://bitbucket.org/o/r",
    "gitlab:o/r",
    "gist:abc123",
    "just-a-name",
    "https://github.com/onlyowner",
    "o/..",
    "-bad/r",
  ])("rejects %j", (url) => {
    expect(parseRepoUrl(url)).toBeUndefined();
  });
});

describe("repositoryField", () => {
  it("reads a string, an object with a url, and nothing else", () => {
    expect(repositoryField({ repository: "github:o/r" })).toBe("github:o/r");
    expect(repositoryField({ repository: { type: "git", url: "git+https://github.com/o/r.git" } })).toBe(
      "git+https://github.com/o/r.git",
    );
    expect(repositoryField({ repository: { type: "git" } })).toBeUndefined();
    expect(repositoryField({ repository: 5 })).toBeUndefined();
    expect(repositoryField({})).toBeUndefined();
    expect(repositoryField(null)).toBeUndefined();
    expect(repositoryField("text")).toBeUndefined();
  });
});

describe("parseReleases", () => {
  it("keeps well-formed entries and tolerates null bodies", () => {
    const releases = parseReleases([
      { tag_name: "v1.0.0", name: "One", body: null, draft: false },
      { tag_name: "v1.1.0", body: "notes", draft: true },
      { name: "no tag" },
      { tag_name: "" },
      null,
      "text",
    ]);
    expect(releases).toEqual([
      { tag: "v1.0.0", name: "One", body: "", draft: false },
      { tag: "v1.1.0", name: "", body: "notes", draft: true },
    ]);
  });

  it("returns nothing for an answer that is not a list", () => {
    expect(parseReleases({ message: "Not Found" })).toEqual([]);
    expect(parseReleases(undefined)).toEqual([]);
  });

  it("reads the recorded GitHub answer", () => {
    expect(parseReleases(fixture("releases-express.json")).length).toBeGreaterThan(3);
  });
});

describe("tagVersion", () => {
  it.each([
    ["v1.2.3", "p", "1.2.3"],
    ["1.2.3", "p", "1.2.3"],
    ["release-1.2.3", "p", "1.2.3"],
    ["p@1.2.3", "p", "1.2.3"],
    ["@scope/p@1.2.3", "@scope/p", "1.2.3"],
  ])("reads %s for %s", (tag, pkg, expected) => {
    const version = tagVersion(tag, pkg);
    expect(version && `${version.major}.${version.minor}.${version.patch}`).toBe(expected);
  });

  it("gives the prerelease part", () => {
    expect(tagVersion("v2.0.0-beta.1", "p")?.prerelease).toEqual(["beta", "1"]);
  });

  it.each([
    ["other@1.2.3", "p"],
    ["nightly", "p"],
    ["v1.2", "p"],
  ])("rejects %s for %s", (tag, pkg) => {
    expect(tagVersion(tag, pkg)).toBeUndefined();
  });
});

describe("filterReleases", () => {
  const all = [
    release("v4.0.0"),
    release("v5.0.0-beta.1"),
    release("v5.0.0"),
    release("v5.0.1", "", { draft: true }),
    release("v4.1.0"),
    release("v4.1.1"),
    release("not-a-version"),
    release("other@5.0.0"),
  ];

  it("keeps releases after `from` up to and including `to`, oldest first", () => {
    expect(filterReleases(all, "pkg", "4.0.0", "5.0.0").map((r) => r.tag)).toEqual([
      "v4.1.0",
      "v4.1.1",
      "v5.0.0-beta.1",
      "v5.0.0",
    ]);
  });

  it("excludes `from` itself and anything newer than `to`", () => {
    expect(filterReleases(all, "pkg", "4.1.0", "4.1.1").map((r) => r.tag)).toEqual(["v4.1.1"]);
  });

  it("drops drafts even inside the range", () => {
    expect(filterReleases(all, "pkg", "5.0.0", "5.0.1")).toEqual([]);
  });

  it("returns nothing for an unparsable range", () => {
    expect(filterReleases(all, "pkg", "latest", "5.0.0")).toEqual([]);
    expect(filterReleases(all, "pkg", "4.0.0", "next")).toEqual([]);
  });

  it("matches monorepo tags of the package only", () => {
    const tags = [release("pkg@1.1.0"), release("other@1.1.0"), release("pkg@1.2.0")];
    expect(filterReleases(tags, "pkg", "1.0.0", "1.2.0").map((r) => r.tag)).toEqual(["pkg@1.1.0", "pkg@1.2.0"]);
  });
});

describe("formatReleases", () => {
  it("writes a heading per release and normalizes line endings", () => {
    const text = formatReleases([
      release("v1.1.0", "- fix\r\n- more\r\n", { name: "Spring" }),
      release("v1.2.0", "", { name: "v1.2.0" }),
    ]);
    expect(text).toBe("## v1.1.0 Spring\n- fix\n- more\n\n## v1.2.0");
  });

  it("is empty for no releases", () => {
    expect(formatReleases([])).toBe("");
  });
});

describe("findBreakingFlags", () => {
  it("lists each keyword once, case-insensitively, in a fixed order", () => {
    const text = "MIGRATION guide\nThis is BREAKING\nbreaking again\nDeprecated api";
    expect(findBreakingFlags(text)).toEqual(["breaking", "deprecated", "migration"]);
  });

  it("finds the keyword inside longer words", () => {
    expect(findBreakingFlags("### Breaking Changes\n- Removed `foo`")).toEqual(["breaking", "removed"]);
  });

  it("is empty when no keyword occurs", () => {
    expect(findBreakingFlags("fixes and features")).toEqual([]);
    expect(BREAKING_KEYWORDS).toHaveLength(4);
  });
});

describe("trimNotes", () => {
  it("returns text that fits unchanged", () => {
    expect(trimNotes("a\nb", 10)).toBe("a\nb");
  });

  it("never exceeds the limit", () => {
    const text = Array.from({ length: 2000 }, (_, i) => `line ${i} of the notes`).join("\n");
    expect(trimNotes(text).length).toBeLessThanOrEqual(MAX_NOTES_CHARS);
  });

  it("keeps lines with a keyword first, then the others from the top, in original order", () => {
    const lines = ["intro", "second", "BREAKING: x", "tail", "Removed y", "end"];
    // "intro\n" + "second\n" + ... : room for the two keyword lines and one ordinary line.
    const limit = "BREAKING: x".length + "Removed y".length + "intro".length + 3;
    expect(trimNotes(lines.join("\n"), limit)).toBe("intro\nBREAKING: x\nRemoved y");
  });

  it("skips a line that does not fit but still takes shorter ones after it", () => {
    const text = ["short", "x".repeat(50), "tiny"].join("\n");
    expect(trimNotes(text, 15)).toBe("short\ntiny");
  });

  it("cuts a single line longer than the limit instead of returning nothing", () => {
    expect(trimNotes("y".repeat(100), 10)).toBe("y".repeat(10));
  });
});
