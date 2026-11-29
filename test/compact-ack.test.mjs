import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileStateStore } from "../src/core/state-store.js";
import { RunService } from "../src/service/run-service.js";
import { callTool } from "../src/mcp/server.js";

const timestamp = "2026-11-06T12:00:00.000Z";
const fingerprint = { canonicalWorkspace: "/work/project", head: "a".repeat(40), worktreeHash: "b".repeat(64), openSpecHash: "c".repeat(64), contextHash: "d".repeat(64) };
const PROTOCOL = "### Full report protocol";
const ACK_KEYS = new Set(["runId", "status", "nodeId", "attempt", "next", "stop", "block"]);
const FORBIDDEN = ["nodeExecutions", "skillResolution", "availableExecutionProfiles", "task", "flowDefinition", "schemaVersion", "createdAt"];

async function fixture(flow) {
  const directory = await mkdtemp(join(tmpdir(), "flow-compact-ack-"));
  const stateStore = new FileStateStore(join(directory, "state"));
  const runService = new RunService({
    stateStore, now: () => timestamp, createId: () => "run_ack1",
    getWorkspaceFingerprint: async () => fingerprint,
    flowResolver: async () => ({ runtime: "codex", profileId: "personal", flowDefinition: flow, flowContentHash: "e".repeat(64), flowGitCommit: "f".repeat(40) })
  });
  return { directory, runService };
}

const receipt = (runId, nodeId, output = { decision: "continue" }, extra = {}) => ({ schemaVersion: "v1", runId, nodeId, status: "completed", recordedAt: timestamp, output, ...extra });
const flow = (extra = {}) => ({ schemaVersion: "v1", id: "ack", ...extra, nodes: [
  { id: "first", model: "openai/gpt-x", effort: "low", prompt: "Do first for {{task}}" },
  { id: "second", after: ["first"], model: "openai/gpt-x", effort: "low", prompt: "Do second" }
] });
const start = (runService) => runService.create({ flowId: "ack", workspace: "/work/project", executionMode: "guided", task: "Inspect the feature" });
const assertAck = (value) => {
  for (const key of Object.keys(value)) assert.ok(ACK_KEYS.has(key), `unexpected ack field ${key}`);
  for (const key of FORBIDDEN) assert.equal(key in value, false, `${key} must not be in the ack`);
};

test("flow_checkpoint returns only the compact ack", async () => {
  const { directory, runService } = await fixture(flow());
  try {
    const run = await start(runService);
    await runService.next(run.id);
    const ack = await runService.checkpoint(run.id, receipt(run.id, "first", { decision: "continue" }, { model: "gpt-x", effort: "low" }));
    assertAck(ack);
    assert.deepEqual(ack, { runId: run.id, status: "running", nodeId: "first" });
    const viaMcp = await callTool({ checkpoint: async () => ack }, "flow_checkpoint", { runId: run.id, receipt: {} });
    assert.deepEqual(viaMcp.structuredContent, ack);
    assert.ok(JSON.stringify(ack).length < 200);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a failed checkpoint ack carries the block", async () => {
  const { directory, runService } = await fixture(flow());
  try {
    const run = await start(runService);
    await runService.next(run.id);
    const ack = await runService.checkpoint(run.id, { ...receipt(run.id, "first"), status: "failed", summary: "boom", model: undefined });
    assertAck(ack);
    assert.equal(ack.status, "blocked");
    assert.deepEqual(ack.block, { reason: "NODE_FAILED", nodeId: "first", details: "boom" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("flow_continue returns a compact ack whose next keeps what dispatch needs", async () => {
  const { directory, runService } = await fixture(flow());
  try {
    const run = await start(runService);
    await runService.next(run.id);
    await runService.block(run.id, { nodeId: "first", reasonCode: "RATE_LIMIT", reason: "limited" });
    const ack = await runService.continueRun(run.id, { reason: "Access restored." });
    assertAck(ack);
    assert.equal(ack.status, "running");
    assert.equal(ack.nodeId, "first");
    assert.equal("attempt" in ack, false); // no attempt tracking without a fallback/profile selection
    assert.equal(ack.block, undefined);
    const [node] = ack.next;
    assert.equal(node.id, "first");
    assert.match(node.prompt, /Do first for Inspect the feature/);
    assert.equal(node.model, "openai/gpt-x");
    assert.equal(node.effort, "low");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a stop rule is reported by flow_next and kept in the run", async () => {
  const { directory, runService } = await fixture(flow({ stopWhen: [{ step: "first", jsonPath: "decision", notEquals: "continue", status: "needs_confirmation", next: "ask" }] }));
  try {
    const run = await start(runService);
    await runService.next(run.id);
    const ack = await runService.checkpoint(run.id, receipt(run.id, "first", { decision: "halt" }, { model: "gpt-x", effort: "low" }));
    assertAck(ack);
    const next = await runService.next(run.id);
    assert.equal(next.status, "stopped");
    assert.equal(next.stop.status, "needs_confirmation");
    const inspected = await runService.get(run.id);
    assert.equal(inspected.status, "stopped");
    assert.deepEqual(inspected.stop, { nodeId: "first", status: "needs_confirmation", next: "ask" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("report protocol is sent on the first dispatch of a run only", async () => {
  const { directory, runService } = await fixture(flow());
  try {
    const run = await start(runService);
    const first = await runService.next(run.id);
    assert.ok(first.nodes[0].prompt.includes(PROTOCOL));
    await runService.checkpoint(run.id, receipt(run.id, "first", { decision: "continue" }, { model: "gpt-x", effort: "low" }));
    const second = await runService.next(run.id);
    assert.equal(second.nodes[0].id, "second");
    assert.equal(second.nodes[0].prompt.includes(PROTOCOL), false);
    assert.match(second.nodes[0].prompt, /Run ID: run_ack1\./);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("flow_inspect keeps the full run state", async () => {
  const { directory, runService } = await fixture(flow());
  try {
    const run = await start(runService);
    await runService.next(run.id);
    await runService.checkpoint(run.id, receipt(run.id, "first", { decision: "continue" }, { model: "gpt-x", effort: "low" }));
    const viaMcp = await callTool({ inspect: (id) => runService.get(id) }, "flow_inspect", { runId: run.id });
    const inspected = viaMcp.structuredContent;
    assert.equal(inspected.id, run.id);
    assert.equal(inspected.status, "running");
    assert.equal(inspected.task, "Inspect the feature");
    assert.equal(inspected.flowId, "ack");
    assert.equal(inspected.reportProtocolDelivered, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
