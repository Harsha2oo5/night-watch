// Agent specs: loads the three Omega agent spec files and checks each one against the
// config (its model) and the tool registry (its tools), so a drifted spec fails at start-up
// and not in the middle of the night.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSpec } from "@future-agi/omega-core";
import { AGENT_NAMES, type AgentName, type NightWatchConfig } from "../core/config.js";
import { fetchChangelogTool } from "../tools/changelog.js";
import { writeReportTool } from "../tools/report.js";
import { runInSandboxTool } from "../tools/sandbox.js";
import { scanDependenciesTool } from "../tools/scan.js";
import { runTestsTool } from "../tools/tester.js";
import { applyUpgradeTool } from "../tools/upgrade.js";
import { prepareWorktreeTool } from "../tools/worktree.js";

export const AGENTS_DIR = path.dirname(fileURLToPath(import.meta.url));

/** The tools each agent may use (docs/ARCHITECTURE.md, section 2). */
export const AGENT_TOOLS: Readonly<Record<AgentName, readonly string[]>> = {
  upgrader: ["prepare_worktree", "apply_upgrade", "fetch_changelog"],
  reviewer: [],
  reporter: ["write_report"],
};

/** Every tool the project registers, by name. */
export const TOOL_NAMES: readonly string[] = [
  prepareWorktreeTool.name,
  applyUpgradeTool.name,
  fetchChangelogTool.name,
  runInSandboxTool.name,
  writeReportTool.name,
  scanDependenciesTool.name,
  runTestsTool.name,
];

export function agentSpecFile(agent: AgentName, dir: string = AGENTS_DIR): string {
  return path.join(dir, `${agent}.agent.json`);
}

/** Thrown when a spec file is missing, is not valid JSON, or disagrees with the config or the tool registry. */
export class AgentSpecError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid agent specs:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "AgentSpecError";
    this.problems = problems;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads and parses one spec file. Throws an AgentSpecError for a missing file or bad JSON. */
export function readAgentSpec(agent: AgentName, dir: string = AGENTS_DIR): AgentSpec {
  const file = agentSpecFile(agent, dir);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new AgentSpecError([`${agent}: cannot read ${file}: ${reason}`]);
  }
  if (!isObject(raw)) {
    throw new AgentSpecError([`${agent}: ${file} must contain a JSON object`]);
  }
  return raw as unknown as AgentSpec;
}

/** The JSON Schema of the structured output the spec declares, or undefined. */
export function outputSchemaOf(spec: AgentSpec): Record<string, unknown> | undefined {
  const omega = isObject(spec.metadata?.omega) ? spec.metadata.omega : undefined;
  const framework = isObject(omega?.framework) ? omega.framework : undefined;
  const output = isObject(framework?.output) ? framework.output : undefined;
  return isObject(output?.schema) ? output.schema : undefined;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function toolProblems(agent: AgentName, spec: AgentSpec, registered: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const tools = spec.tools ?? [];
  if (spec.tools === undefined) {
    problems.push(`${agent}: the spec must list its tools (an empty list for none)`);
  }
  for (const name of tools) {
    if (!registered.has(name)) {
      problems.push(`${agent}: tool "${name}" is not in the tool registry`);
    }
  }
  if (!sameList(tools, AGENT_TOOLS[agent])) {
    problems.push(`${agent}: tools must be [${AGENT_TOOLS[agent].join(", ")}], got [${tools.join(", ")}]`);
  }
  return problems;
}

function outputProblems(agent: AgentName, spec: AgentSpec): string[] {
  const schema = outputSchemaOf(spec);
  if (schema === undefined) {
    return [`${agent}: the spec declares no structured output schema`];
  }
  return schema.type === "object" ? [] : [`${agent}: the output schema must be an object schema`];
}

/** Every way one spec disagrees with the config, the tool registry and the no-question rule. */
export function checkAgentSpec(
  agent: AgentName,
  spec: AgentSpec,
  models: NightWatchConfig["models"],
  registered: ReadonlySet<string> = new Set(TOOL_NAMES),
): string[] {
  const problems: string[] = [];
  if (spec.model !== models[agent].model) {
    problems.push(`${agent}: model is "${spec.model}" but the config says "${models[agent].model}"`);
  }
  problems.push(...toolProblems(agent, spec, registered), ...outputProblems(agent, spec));
  if (!(spec.guardrails ?? []).some((guardrail) => guardrail.builtin === "secrets")) {
    problems.push(`${agent}: the no-secrets builtin guardrail is missing`);
  }
  if (typeof spec.instructions !== "string" || !/never ask/i.test(spec.instructions)) {
    problems.push(`${agent}: the instructions must forbid asking questions ("Never ask ...")`);
  }
  return problems;
}

export interface LoadAgentsOptions {
  /** Folder with the spec files; defaults to this folder. */
  dir?: string;
  /** Registered tool names; defaults to the project's tools. */
  registered?: ReadonlySet<string>;
}

/** Loads the three specs and checks them. Throws one AgentSpecError that lists every problem. */
export function loadAgents(
  config: Pick<NightWatchConfig, "models">,
  options: LoadAgentsOptions = {},
): Record<AgentName, AgentSpec> {
  const problems: string[] = [];
  const specs: Partial<Record<AgentName, AgentSpec>> = {};
  for (const agent of AGENT_NAMES) {
    try {
      const spec = readAgentSpec(agent, options.dir);
      specs[agent] = spec;
      problems.push(...checkAgentSpec(agent, spec, config.models, options.registered));
    } catch (error) {
      if (!(error instanceof AgentSpecError)) {
        throw error;
      }
      problems.push(...error.problems);
    }
  }
  if (problems.length > 0) {
    throw new AgentSpecError(problems);
  }
  return specs as Record<AgentName, AgentSpec>;
}
