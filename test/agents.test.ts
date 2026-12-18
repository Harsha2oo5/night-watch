import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENTS_DIR,
  AGENT_TOOLS,
  AgentSpecError,
  TOOL_NAMES,
  agentSpecFile,
  checkAgentSpec,
  loadAgents,
  outputSchemaOf,
  readAgentSpec,
} from "../src/agents/index.js";
import { AGENT_NAMES, parseConfig } from "../src/core/config.js";

const config = parseConfig({ targetRepo: "targets/example-app" }, process.cwd());

type Schema = {
  type: string;
  properties: Record<string, { type: string; enum?: string[] }>;
  required: string[];
  additionalProperties: boolean;
};

function schemaOf(agent: (typeof AGENT_NAMES)[number]): Schema {
  const spec = readAgentSpec(agent);
  return outputSchemaOf(spec) as unknown as Schema;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "night-watch-agents-"));
  for (const agent of AGENT_NAMES) {
    cpSync(agentSpecFile(agent), agentSpecFile(agent, dir));
  }
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function editSpec(agent: (typeof AGENT_NAMES)[number], change: (spec: Record<string, unknown>) => void): void {
  const file = agentSpecFile(agent, dir);
  const spec = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  change(spec);
  writeFileSync(file, JSON.stringify(spec));
}

function problemsOf(): readonly string[] {
  try {
    loadAgents(config, { dir });
  } catch (error) {
    if (error instanceof AgentSpecError) {
      return error.problems;
    }
    throw error;
  }
  return [];
}

describe("the shipped agent specs", () => {
  it("load and match the config and the tool registry", () => {
    const agents = loadAgents(config);
    expect(Object.keys(agents).sort((a, b) => a.localeCompare(b))).toEqual(["reporter", "reviewer", "upgrader"]);
    expect(AGENTS_DIR).toBe(path.dirname(agentSpecFile("upgrader")));
  });

  it("use the model from the config", () => {
    const agents = loadAgents(config);
    expect(agents.upgrader.model).toBe("groq:openai/gpt-oss-20b");
    expect(agents.reviewer.model).toBe("groq:openai/gpt-oss-120b");
    expect(agents.reporter.model).toBe("groq:openai/gpt-oss-120b");
  });

  it("list only their own tools, all registered", () => {
    const agents = loadAgents(config);
    expect(agents.upgrader.tools).toEqual(["prepare_worktree", "apply_upgrade", "fetch_changelog"]);
    expect(agents.reviewer.tools).toEqual([]);
    expect(agents.reporter.tools).toEqual(["write_report"]);
    for (const agent of AGENT_NAMES) {
      for (const name of AGENT_TOOLS[agent]) {
        expect(TOOL_NAMES).toContain(name);
      }
    }
  });

  it("declare the structured output of the architecture", () => {
    const upgrader = schemaOf("upgrader");
    expect(Object.keys(upgrader.properties).sort((a, b) => a.localeCompare(b))).toEqual(["branch", "breakingFlags", "changelogSummary"]);
    expect(upgrader.properties.breakingFlags?.type).toBe("array");

    const reviewer = schemaOf("reviewer");
    expect(reviewer.properties.verdict?.enum).toEqual(["safe", "review", "broken"]);
    expect(reviewer.properties.risk?.enum).toEqual(["low", "med", "high"]);
    expect([...reviewer.required].sort((a, b) => a.localeCompare(b))).toEqual(["reason", "risk", "verdict"]);

    for (const agent of AGENT_NAMES) {
      const schema = schemaOf(agent);
      expect(schema.type).toBe("object");
      expect(schema.additionalProperties).toBe(false);
      expect(schema.required.length).toBeGreaterThan(0);
    }
  });

  it("never ask a question and carry the no-secrets guardrail", () => {
    for (const agent of AGENT_NAMES) {
      const spec = readAgentSpec(agent);
      expect(spec.instructions).toMatch(/never ask the user or anyone else a question/i);
      expect(spec.instructions).toMatch(/say so/i);
      expect(spec.tools ?? []).not.toContain("ask_user");
      expect(spec.guardrails?.some((guardrail) => guardrail.builtin === "secrets")).toBe(true);
    }
  });
});

describe("loadAgents problems", () => {
  it("passes for an unchanged copy of the specs", () => {
    expect(problemsOf()).toEqual([]);
  });

  it("reports a model that differs from the config", () => {
    editSpec("reviewer", (spec) => {
      spec.model = "groq:openai/gpt-oss-20b";
    });
    expect(problemsOf()).toEqual([expect.stringContaining('reviewer: model is "groq:openai/gpt-oss-20b"')]);
  });

  it("reports a tool that is not registered and a tool list that differs", () => {
    editSpec("upgrader", (spec) => {
      spec.tools = ["prepare_worktree", "apply_upgrade", "launch_missiles"];
    });
    const problems = problemsOf();
    expect(problems).toContainEqual(expect.stringContaining('tool "launch_missiles" is not in the tool registry'));
    expect(problems).toContainEqual(expect.stringContaining("upgrader: tools must be ["));
  });

  it("reports a spec with no tools list", () => {
    editSpec("reviewer", (spec) => {
      delete spec.tools;
    });
    expect(problemsOf()).toContainEqual(expect.stringContaining("must list its tools"));
  });

  it("reports a missing output schema and a non-object one", () => {
    editSpec("reporter", (spec) => {
      delete spec.metadata;
    });
    editSpec("reviewer", (spec) => {
      spec.metadata = { omega: { framework: { output: { schema: { type: "string" } } } } };
    });
    const problems = problemsOf();
    expect(problems).toContainEqual(expect.stringContaining("reporter: the spec declares no structured output schema"));
    expect(problems).toContainEqual(expect.stringContaining("reviewer: the output schema must be an object schema"));
  });

  it("reports a missing guardrail and instructions that allow questions", () => {
    editSpec("upgrader", (spec) => {
      spec.guardrails = [];
      spec.instructions = "Ask the user whenever unsure.";
    });
    const problems = problemsOf();
    expect(problems).toContainEqual(expect.stringContaining("no-secrets builtin guardrail is missing"));
    expect(problems).toContainEqual(expect.stringContaining("must forbid asking questions"));
  });

  it("reports a missing file and invalid JSON, one problem each", () => {
    rmSync(agentSpecFile("upgrader", dir));
    writeFileSync(agentSpecFile("reviewer", dir), "{ not json");
    writeFileSync(agentSpecFile("reporter", dir), "[1]");
    const problems = problemsOf();
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("upgrader: cannot read");
    expect(problems[1]).toContain("reviewer: cannot read");
    expect(problems[2]).toContain("reporter:");
    expect(problems[2]).toContain("must contain a JSON object");
  });

  it("checks a spec against a custom registry", () => {
    const spec = readAgentSpec("reporter");
    expect(checkAgentSpec("reporter", spec, config.models, new Set())).toContainEqual(
      expect.stringContaining('tool "write_report" is not in the tool registry'),
    );
  });
});
