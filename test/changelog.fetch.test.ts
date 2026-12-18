import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FETCH_TIMEOUT_MS,
  MAX_NOTES_CHARS,
  MAX_RELEASE_PAGES,
  RELEASES_PER_PAGE,
  createChangelogTool,
  fetchChangelog,
  fetchChangelogTool,
  type ChangelogResult,
  type FetchFn,
} from "../src/tools/changelog.js";

function fixtureText(name: string): string {
  return readFileSync(new URL(`./fixtures/changelog/${name}`, import.meta.url), "utf8");
}

function json(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

type Route = Response | Error | ((url: string, init: RequestInit) => Promise<Response>);

/** A fake fetch: each URL prefix maps to a recorded answer. Unknown URLs fail the test. */
function fakeFetch(routes: Record<string, Route>) {
  return vi.fn<FetchFn>(async (input, init) => {
    const url = String(input);
    // The longest matching prefix wins, so a page-specific route beats the general one.
    const key = Object.keys(routes)
      .filter((prefix) => url.startsWith(prefix))
      .sort((a, b) => b.length - a.length)[0];
    if (key === undefined) {
      throw new Error(`unexpected request: ${url}`);
    }
    const route = routes[key] as Route;
    if (route instanceof Error) {
      throw route;
    }
    return typeof route === "function" ? route(url, init ?? {}) : route.clone();
  });
}

const REGISTRY = "https://registry.npmjs.org/express";
const RELEASES = "https://api.github.com/repos/expressjs/express/releases";

function expressRoutes(extra: Record<string, Route> = {}): Record<string, Route> {
  return {
    [REGISTRY]: json(fixtureText("registry-express.json")),
    [RELEASES]: json(fixtureText("releases-express.json")),
    ...extra,
  };
}

function unavailableReason(result: ChangelogResult): string {
  expect(result).toMatchObject({ notes: "", breakingFlags: [], source: "unavailable" });
  return result.source === "unavailable" ? result.reason : "";
}

describe("fetchChangelog", () => {
  const savedToken = process.env.GITHUB_TOKEN;
  beforeEach(() => {
    delete process.env.GITHUB_TOKEN;
  });
  afterEach(() => {
    if (savedToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = savedToken;
    }
  });

  it("returns the notes between the versions and the breaking flags", async () => {
    const fetchFn = fakeFetch(expressRoutes());
    const result = await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: fetchFn });
    expect(result.source).toBe("github-releases");
    expect(result.breakingFlags).toEqual(["breaking", "removed", "deprecated", "migration"]);
    // Oldest first; the draft, the `from` release and the older 4.21.1 are not in it.
    const headings = result.notes.split("\n").filter((line) => line.startsWith("## v"));
    expect(headings).toEqual(["## v5.0.0-beta.3 5.0.0-beta.3", "## v5.0.0 5.0.0", "## v5.0.1 5.0.1", "## v5.1.0 5.1.0"]);
    expect(result.notes).toContain("Removed `app.del()`");
    expect(result.notes).not.toContain("Unreleased draft");
    expect(result.notes).not.toContain("path-to-regexp");
    expect(result.notes).not.toContain("\r");
  });

  it("asks the registry, then the GitHub releases of the repository it names", async () => {
    const fetchFn = fakeFetch(expressRoutes());
    await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: fetchFn });
    expect(fetchFn.mock.calls.map(([url]) => String(url))).toEqual([
      REGISTRY,
      `${RELEASES}?per_page=${RELEASES_PER_PAGE}&page=1`,
    ]);
  });

  it("encodes a scoped package name for the registry", async () => {
    const fetchFn = fakeFetch({ "https://registry.npmjs.org/@acme%2Fx": json({ name: "@acme/x" }) });
    await fetchChangelog("@acme/x", "1.0.0", "1.1.0", { fetch: fetchFn });
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe("https://registry.npmjs.org/@acme%2Fx");
  });

  it("reads a repository given as a string shorthand", async () => {
    const fetchFn = fakeFetch({
      "https://registry.npmjs.org/tiny-lib": json(fixtureText("registry-string-repo.json")),
      "https://api.github.com/repos/acme/tiny-lib/releases": json([
        { tag_name: "v2.0.0", name: "2.0.0", body: "Fresh start", draft: false },
      ]),
    });
    const result = await fetchChangelog("tiny-lib", "1.0.0", "2.0.0", { fetch: fetchFn });
    expect(result).toEqual({ notes: "## v2.0.0 2.0.0\nFresh start", breakingFlags: [], source: "github-releases" });
  });

  it("sends a GitHub token only to the GitHub API, and only when one is set", async () => {
    const withToken = fakeFetch(expressRoutes());
    await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: withToken, githubToken: "ghp_exampletoken" });
    const [registryCall, githubCall] = withToken.mock.calls;
    expect((registryCall?.[1]?.headers as Record<string, string>).Authorization).toBeUndefined();
    expect((githubCall?.[1]?.headers as Record<string, string>).Authorization).toBe("Bearer ghp_exampletoken");

    const without = fakeFetch(expressRoutes());
    await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: without });
    expect((without.mock.calls[1]?.[1]?.headers as Record<string, string>).Authorization).toBeUndefined();

    const blank = fakeFetch(expressRoutes());
    await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: blank, githubToken: "  " });
    expect((blank.mock.calls[1]?.[1]?.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("falls back to the GITHUB_TOKEN environment variable", async () => {
    process.env.GITHUB_TOKEN = "env-token-value";
    const fetchFn = fakeFetch(expressRoutes());
    await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: fetchFn });
    expect((fetchFn.mock.calls[1]?.[1]?.headers as Record<string, string>).Authorization).toBe(
      "Bearer env-token-value",
    );
  });

  it("returns unavailable when the package is not on the registry", async () => {
    const fetchFn = fakeFetch(expressRoutes({ [REGISTRY]: json({ error: "Not found" }, 404) }));
    const result = await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: fetchFn });
    expect(unavailableReason(result)).toBe("npm registry not found (404)");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("returns unavailable when the repository field is missing or not on GitHub", async () => {
    for (const [name, file] of [
      ["orphan-lib", "registry-no-repo.json"],
      ["gitlab-lib", "registry-gitlab.json"],
    ] as const) {
      const fetchFn = fakeFetch({ [`https://registry.npmjs.org/${name}`]: json(fixtureText(file)) });
      const result = await fetchChangelog(name, "0.1.0", "1.0.0", { fetch: fetchFn });
      expect(unavailableReason(result)).toBe(`npm metadata of ${name} has no GitHub repository`);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    [403, "GitHub releases rate limited or forbidden (403)"],
    [429, "GitHub releases rate limited or forbidden (429)"],
    [404, "GitHub releases not found (404)"],
    [500, "GitHub releases answered HTTP 500"],
  ])("returns unavailable when GitHub answers %i", async (status, reason) => {
    const fetchFn = fakeFetch(expressRoutes({ [RELEASES]: json({ message: "no" }, status) }));
    const result = await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: fetchFn });
    expect(unavailableReason(result)).toBe(reason);
  });

  it("returns unavailable on a network failure, and redacts secrets in the reason", async () => {
    const fetchFn = fakeFetch(expressRoutes({ [RELEASES]: new Error("connect ECONNREFUSED token=abc12345") }));
    const reason = unavailableReason(await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: fetchFn }));
    expect(reason).toMatch(/^GitHub releases request failed: connect ECONNREFUSED/);
    expect(reason).not.toContain("abc12345");
  });

  it("returns unavailable for a thrown non-Error value and for a body that is not JSON", async () => {
    const thrown = vi.fn<FetchFn>(() => Promise.reject("plain text"));
    expect(unavailableReason(await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: thrown }))).toBe(
      "npm registry request failed: plain text",
    );

    const html = fakeFetch(expressRoutes({ [REGISTRY]: json("<html>Bad gateway</html>") }));
    expect(unavailableReason(await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: html }))).toMatch(
      /^npm registry request failed:/,
    );
  });

  it("times out a request that never answers, using an AbortController", async () => {
    const hang = (_url: string, init: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    const fetchFn = fakeFetch(expressRoutes({ [RELEASES]: hang }));
    const result = await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: fetchFn, timeoutMs: 20 });
    expect(unavailableReason(result)).toBe("GitHub releases timed out after 20 ms");
    expect(FETCH_TIMEOUT_MS).toBeGreaterThan(1_000);
  });

  it("returns unavailable when no release falls in the range", async () => {
    const fetchFn = fakeFetch(expressRoutes());
    const result = await fetchChangelog("express", "5.1.0", "5.1.1", { fetch: fetchFn });
    expect(unavailableReason(result)).toBe("no GitHub releases of expressjs/express between 5.1.0 and 5.1.1");
  });

  it("returns unavailable when GitHub answers with something that is not a list", async () => {
    const fetchFn = fakeFetch(expressRoutes({ [RELEASES]: json({ message: "odd" }) }));
    const result = await fetchChangelog("express", "4.21.2", "5.1.0", { fetch: fetchFn });
    expect(unavailableReason(result)).toMatch(/^no GitHub releases/);
  });

  it.each([
    ["not a package!", "1.0.0", "2.0.0", /not a valid npm package name/],
    ["express", "latest", "2.0.0", /versions must look like/],
    ["express", "1.0.0", "next", /versions must look like/],
    ["express", "2.0.0", "2.0.0", /is not newer than/],
    ["express", "3.0.0", "2.0.0", /is not newer than/],
  ])("rejects the input (%s, %s, %s) without any request", async (pkg, from, to, pattern) => {
    const fetchFn = fakeFetch({});
    const reason = unavailableReason(await fetchChangelog(pkg, from, to, { fetch: fetchFn }));
    expect(reason).toMatch(pattern);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("caps the notes and prefers lines about breaking changes", async () => {
    const filler = Array.from({ length: 600 }, (_, i) => `* routine change number ${i}`).join("\n");
    const body = `${filler}\n* BREAKING: the late line about the rewrite\n${filler}`;
    const fetchFn = fakeFetch(
      expressRoutes({ [RELEASES]: json([{ tag_name: "v5.0.0", name: "", body, draft: false }]) }),
    );
    const result = await fetchChangelog("express", "4.0.0", "5.0.0", { fetch: fetchFn });
    expect(result.source).toBe("github-releases");
    expect(result.notes.length).toBeLessThanOrEqual(MAX_NOTES_CHARS);
    expect(result.notes).toContain("BREAKING: the late line about the rewrite");
    expect(result.breakingFlags).toEqual(["breaking"]);
  });

  it("reads further pages while a page is full, up to the page limit", async () => {
    const pageOf = (start: number): unknown[] =>
      Array.from({ length: RELEASES_PER_PAGE }, (_, i) => ({
        tag_name: `v1.${start + i}.0`,
        name: "",
        body: `note ${start + i}`,
        draft: false,
      }));
    const fetchFn = fakeFetch(
      expressRoutes({
        [`${RELEASES}?per_page=${RELEASES_PER_PAGE}&page=1`]: json(pageOf(200)),
        [`${RELEASES}?per_page=${RELEASES_PER_PAGE}&page=2`]: json(pageOf(100)),
        [`${RELEASES}?per_page=${RELEASES_PER_PAGE}&page=3`]: json(pageOf(0)),
      }),
    );
    const result = await fetchChangelog("express", "1.0.0", "1.299.0", { fetch: fetchFn });
    expect(fetchFn.mock.calls).toHaveLength(1 + MAX_RELEASE_PAGES);
    // The notes are cut to the limit, so only their size and source are checked here.
    expect(result.source).toBe("github-releases");
    expect(result.notes.length).toBeLessThanOrEqual(MAX_NOTES_CHARS);
  });

  it("keeps the releases already read when a later page fails", async () => {
    const full = Array.from({ length: RELEASES_PER_PAGE }, (_, i) => ({
      tag_name: `v1.${i + 1}.0`,
      name: "",
      body: `note ${i + 1}`,
      draft: false,
    }));
    const fetchFn = fakeFetch(
      expressRoutes({
        [`${RELEASES}?per_page=${RELEASES_PER_PAGE}&page=1`]: json(full),
        [`${RELEASES}?per_page=${RELEASES_PER_PAGE}&page=2`]: json({ message: "limit" }, 403),
      }),
    );
    const result = await fetchChangelog("express", "1.0.0", "1.5.0", { fetch: fetchFn });
    expect(result.source).toBe("github-releases");
    expect(result.notes).toContain("note 5");
  });

  it("uses the global fetch when none is given, and never throws", async () => {
    const stub = vi.fn<FetchFn>(() => Promise.reject(new Error("offline")));
    vi.stubGlobal("fetch", stub);
    try {
      const result = await fetchChangelog("express", "4.21.2", "5.1.0");
      expect(unavailableReason(result)).toBe("npm registry request failed: offline");
      expect(stub).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("fetch_changelog tool", () => {
  it("is registered with a strict input schema and a read-only annotation", () => {
    expect(fetchChangelogTool.name).toBe("fetch_changelog");
    const schema = fetchChangelogTool.inputSchema as {
      type: string;
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, { type: string }>;
    };
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["pkg", "from", "to"]);
    expect(Object.keys(schema.properties).sort()).toEqual(["from", "pkg", "to"]);
    expect(fetchChangelogTool.annotations).toMatchObject({ risk: "low", destructive: false, readOnly: true });
  });

  it("returns the changelog, and an unavailable result instead of throwing", async () => {
    const good = createChangelogTool({ fetch: fakeFetch(expressRoutes()), githubToken: "" });
    const found = await good.execute({ pkg: "express", from: "5.0.0", to: "5.1.0" }, {} as never);
    expect(found).toMatchObject({ source: "github-releases", breakingFlags: ["deprecated"] });

    const down = createChangelogTool({ fetch: vi.fn<FetchFn>(() => Promise.reject(new Error("offline"))) });
    const missing = await down.execute({ pkg: "express", from: "5.0.0", to: "5.1.0" }, {} as never);
    expect(missing).toMatchObject({ notes: "", breakingFlags: [], source: "unavailable" });
  });
});
