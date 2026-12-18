import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGENTS_DIR, TOOL_NAMES, readAgentSpec } from "../src/agents/index.js";
import { AGENT_NAMES } from "../src/core/config.js";

type Node = {
  id: string;
  kind: string;
  config?: { agentId?: string; tool?: string; workflow?: Workflow };
};
type Edge = { id: string; source: string; target: string; kind: string };
type Workflow = { entryNodeIds: string[]; outputNodeId: string; nodes: Node[]; edges: Edge[] };

const file = path.join(AGENTS_DIR, "..", "workflow", "night-watch.workflow.json");
const workflow = JSON.parse(readFileSync(file, "utf8")) as Workflow;

const job = workflow.nodes.find((node) => node.id === "jobs")?.config?.workflow as Workflow;

/** Follows the "next" edges from the entry node and returns the node ids in order. */
function order(graph: Workflow): string[] {
  const ids = [graph.entryNodeIds[0] as string];
  for (;;) {
    const last = ids[ids.length - 1];
    const edge = graph.edges.find((e) => e.source === last && (e.kind === "next" || e.kind === "branch"));
    if (edge === undefined) {
      return ids;
    }
    ids.push(edge.target);
  }
}

function allNodes(graph: Workflow): Node[] {
  return graph.nodes.flatMap((node) => [node, ...(node.config?.workflow ? allNodes(node.config.workflow) : [])]);
}

describe("night-watch workflow graph", () => {
  it("runs input, scout, decision, map, reporter, output in order", () => {
    expect(workflow.nodes.map((node) => [node.id, node.kind])).toEqual([
      ["input", "input"],
      ["scout", "tool"],
      ["any-jobs", "decision"],
      ["jobs", "map"],
      ["reporter", "agent"],
      ["output", "output"],
    ]);
    expect(order(workflow)).toEqual(["input", "scout", "any-jobs", "jobs", "reporter", "output"]);
    expect(workflow.outputNodeId).toBe("output");
  });

  it("skips the map straight to the reporter when there are no jobs", () => {
    const fallback = workflow.edges.find((edge) => edge.source === "any-jobs" && edge.kind === "fallback");
    expect(fallback?.target).toBe("reporter");
  });

  it("maps upgrader, tester, reviewer over each job", () => {
    expect(job.nodes.map((node) => node.id)).toEqual(["job", "upgrader", "tester", "reviewer", "result"]);
    expect(order(job)).toEqual(["job", "upgrader", "tester", "reviewer", "result"]);
    expect(job.outputNodeId).toBe("result");
  });

  it("only references agents that exist in src/agents", () => {
    const known = new Set(AGENT_NAMES.map((name) => readAgentSpec(name).id));
    const used = allNodes(workflow).flatMap((node) => (node.config?.agentId ? [node.config.agentId] : []));
    expect(used.sort()).toEqual(["night-watch-reporter", "night-watch-reviewer", "night-watch-upgrader"]);
    for (const id of used) {
      expect(known.has(id)).toBe(true);
    }
  });

  it("only references registered tools", () => {
    const used = allNodes(workflow).flatMap((node) => (node.config?.tool ? [node.config.tool] : []));
    expect(used.sort()).toEqual(["run_tests", "scan_dependencies"]);
    for (const tool of used) {
      expect(TOOL_NAMES).toContain(tool);
    }
  });
});
