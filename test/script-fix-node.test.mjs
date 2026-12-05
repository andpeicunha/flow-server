import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseFlowDocument, validateFlowDocument } from "../src/core/flow-document.js";
import { FileStateStore } from "../src/core/state-store.js";
import { FlowSourceService } from "../src/service/flow-source-service.js";
import { RunReviewService } from "../src/service/run-review-service.js";
import { RunService } from "../src/service/run-service.js";

const script = { timeoutSec: 20, steps: [{ id: "lint", argv: ["lint"] }, { id: "unit", argv: ["unit"] }], capture: ["head"] };

const baseNodes = () => [
  { id: "build", agent: "builder", prompt: "Build {{task}}" },
  { id: "quality_gate", after: ["build"], retry: 2, fixNode: "fix_gate", script },
  { id: "fix_gate", after: ["quality_gate"], agent: "fixer", model: "m/fixer", effort: "low", retry: 1, prompt: "Fix gate: {{step.quality_gate}}" },
  { id: "closeout", after: ["quality_gate"], agent: "oracle", prompt: "Done: {{step.quality_gate}}" }
];

const doc = (nodes = baseNodes(), schemaVersion = "v2") => ({ schemaVersion, id: "script-fix-flow", nodes });
const invalid = (value, label) => assert.throws(() => validateFlowDocument(value), { code: "INVALID_FLOW_DOCUMENT" }, label);

test("validation accepts fixNode on v2 script nodes with explicit or default retry", () => {
  const parsed = validateFlowDocument(doc());
  assert.equal(parsed.nodes[1].fixNode, "fix_gate");
  assert.equal(parsed.nodes[1].retry, 2);

  const withDefaultRetry = baseNodes().map((node) => node.id === "quality_gate" ? { id: "quality_gate", after: ["build"], fixNode: "fix_gate", script } : node);
  assert.equal(validateFlowDocument(doc(withDefaultRetry)).nodes[1].retry, undefined);

  const withoutAfterOnFix = baseNodes().map((node) => node.id === "fix_gate" ? { ...node, after: undefined } : node);
  assert.equal(validateFlowDocument(doc(withoutAfterOnFix)).nodes[1].fixNode, "fix_gate");

  const yaml = [
    "schemaVersion: v2",
    "id: gate-yaml",
    "nodes:",
    "  - id: quality_gate",
    "    fixNode: fix_gate",
    "    retry: 2",
    "    script:",
    "      timeoutSec: 30",
    "      steps:",
    "        - id: lint",
    "          argv: [npm, run, lint]",
    "  - id: fix_gate",
    "    after: [quality_gate]",
    "    agent: fixer",
    "    prompt: Fix it"
  ].join("\n");
  assert.equal(parseFlowDocument(yaml).nodes[0].fixNode, "fix_gate");
});

test("validation rejects invalid fixNode targets, sharing, cycles, agent fields and out-of-range retry on script nodes", () => {
  const patch = (id, extra) => baseNodes().map((node) => node.id === id ? { ...node, ...extra } : node);
  invalid(doc(baseNodes(), "v1"), "v1");
  invalid(doc(patch("quality_gate", { fixNode: "missing" })), "missing target");
  invalid(doc(patch("quality_gate", { fixNode: "quality_gate" })), "self target");
  invalid(doc(patch("quality_gate", { fixNode: 42 })), "non-string fixNode");
  invalid(doc([...baseNodes().filter((node) => node.id !== "fix_gate"), { id: "fix_gate", script }]), "script target");
  invalid(doc(patch("fix_gate", { when: { step: "quality_gate", jsonPath: "status", equals: "fail" } })), "fix with when");
  invalid(doc(patch("fix_gate", { fixNode: "closeout" })), "fix with fixNode");
  invalid(doc([...baseNodes(), { id: "second_gate", after: ["closeout"], fixNode: "fix_gate", script }]), "shared between two scripts");
  invalid(doc([...baseNodes(), { id: "agent_verify", after: ["closeout"], fixNode: "fix_gate", agent: "auditor" }]), "shared between script and agent");
  invalid(doc(patch("quality_gate", { after: ["fix_gate"] })), "cycle verify depends on fix");
  invalid(doc(patch("fix_gate", { after: ["closeout"] })), "fix depends on downstream node");
  invalid(doc([...baseNodes(), { id: "side", agent: "a" }].map((node) => node.id === "fix_gate" ? { ...node, after: ["quality_gate", "side"] } : node)), "fix depends on unrelated node");
  invalid(doc(patch("closeout", { after: ["fix_gate"] })), "downstream depends on fix");
  invalid(doc([...baseNodes(), { id: "tail", after: ["closeout"], when: { step: "fix_gate", jsonPath: "status", equals: "fixed" } }]), "when references fix");
  invalid(doc(patch("quality_gate", { agent: "builder" })), "script mixes agent");
  invalid(doc(patch("quality_gate", { model: "m/x" })), "script mixes model");
  invalid(doc(patch("quality_gate", { prompt: "hi" })), "script mixes prompt");
  for (const badRetry of [-1, 11, 1.5, "2"]) invalid(doc(patch("quality_gate", { retry: badRetry })), `retry=${badRetry}`);
});

async function createWorld({ retry = 2, fixPrompt = "Fix gate: {{step.quality_gate}}", withFixNode = true, extraNodes = [] } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "script-fix-e2e-")));
  const [bin, flows, workspace, state] = ["bin", "flows", "workspace", "state"].map((name) => join(root, name));
  for (const dir of [bin, flows, workspace, state]) await mkdir(dir);
  const writeTool = async (name, body) => {
    await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(bin, name), 0o755);
  };
  await writeTool("lint", [
    `echo lint >> "$PWD/lint-runs.txt"`,
    `code=$(cat "$PWD/lint-exit" 2>/dev/null || echo 0)`,
    `if [ "$code" != "0" ]; then`,
    `  cat "$PWD/lint-output" >&2 2>/dev/null || echo "default lint failure" >&2`,
    `fi`,
    `exit "$code"`
  ].join("\n"));
  await writeTool("unit", [
    `echo unit >> "$PWD/unit-runs.txt"`,
    `code=$(cat "$PWD/unit-exit" 2>/dev/null || echo 0)`,
    `if [ "$code" != "0" ]; then`,
    `  cat "$PWD/unit-output" >&2 2>/dev/null || echo "default unit failure" >&2`,
    `fi`,
    `exit "$code"`
  ].join("\n"));

  const gateNode = {
    id: "quality_gate",
    ...(retry === null ? {} : { retry }),
    ...(withFixNode ? { fixNode: "fix_gate" } : {}),
    script: { timeoutSec: 20, steps: [{ id: "lint", argv: ["lint"] }, { id: "unit", argv: ["unit"] }] }
  };
  const nodes = [
    gateNode,
    ...(withFixNode ? [{ id: "fix_gate", after: ["quality_gate"], agent: "fixer", model: "m/fixer", effort: "low", retry: 1, prompt: fixPrompt }] : []),
    { id: "closeout", after: ["quality_gate"], agent: "oracle", prompt: "Summary: {{step.quality_gate}} | Ctx: {{context}}" },
    ...extraNodes
  ];
  await writeFile(join(flows, "gated.json"), JSON.stringify({ schemaVersion: "v2", id: "gated", nodes }, null, 2));
  const configPath = join(root, "sources.json");
  await writeFile(configPath, JSON.stringify({
    schemaVersion: "v1",
    sources: [{
      id: "localp",
      mode: "local",
      path: flows,
      workspaceRoots: [workspace],
      sync: { pull: "confirm", push: "manual" },
      execution: { runtime: "claude" },
      policy: { scripts: { path: [bin, "/usr/bin", "/bin"], allow: [["lint"], ["unit"], ["slow"]] } }
    }]
  }));
  const sources = new FlowSourceService({ configPath });
  await sources.initialize();
  let seq = 0;
  const stateStore = new FileStateStore(state);
  const runService = new RunService({
    stateStore,
    flowResolver: (selection) => sources.resolve(selection),
    createId: () => `run_sf${++seq}`,
    now: () => "2026-12-05T12:00:00.000Z",
    getWorkspaceFingerprint: async () => { throw new Error("none"); }
  });
  const countRuns = async (file) => (await readFile(join(workspace, file), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  const start = () => runService.create({ flowId: "gated", profileId: "localp", workspace, executionMode: "guided", task: "Ship clean code" });
  const fixReceipt = (runId, attempt = 1, output = { status: "fixed" }, status = "completed") => ({
    schemaVersion: "v1", runId, nodeId: "fix_gate", status, recordedAt: "2026-12-05T12:01:00.000Z",
    attempt, runtime: "claude", model: "m/fixer", effort: "low", ...(output ? { output } : {})
  });
  const closeoutReceipt = (runId) => ({
    schemaVersion: "v1", runId, nodeId: "closeout", status: "completed", recordedAt: "2026-12-05T12:02:00.000Z",
    runtime: "claude", output: { status: "done" }
  });
  return { root, bin, workspace, stateStore, runService, countRuns, start, writeTool, fixReceipt, closeoutReceipt, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("script fails -> opens fixNode automatically with failedStep, exitCode and redacted failureTail -> fix passes -> script reruns and passes", async () => {
  const w = await createWorld();
  try {
    await writeFile(join(w.workspace, "lint-exit"), "2");
    await writeFile(join(w.workspace, "lint-output"), "src/app.js:14:5 unused variable x\ntoken=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n");

    const run = await w.start();
    const firstNext = await w.runService.next(run.id);
    assert.deepEqual(firstNext.nodes.map((node) => [node.id, node.kind]), [["quality_gate", "script"]]);

    const firstAck = await w.runService.runScript(run.id, "quality_gate");
    assert.equal(firstAck.status, "running");
    assert.deepEqual(firstAck.script, { status: "fail", exitCode: 2, failedStep: "lint" });
    assert.equal(await w.countRuns("lint-runs.txt"), 1);
    assert.equal(await w.countRuns("unit-runs.txt"), 0);

    const fixNext = await w.runService.next(run.id);
    assert.equal(fixNext.status, "ready");
    assert.deepEqual(fixNext.nodes.map((node) => [node.id, node.attempt, node.model]), [["fix_gate", 1, "m/fixer"]]);
    const fixPrompt = fixNext.nodes[0].prompt;
    assert.match(fixPrompt, /"failedStep": "lint"/);
    assert.match(fixPrompt, /"exitCode": 2/);
    assert.match(fixPrompt, /src\/app\.js:14:5 unused variable x/);
    assert.ok(!fixPrompt.includes("ghp_abcdefghijklmnopqrstuvwxyz0123456789"));
    assert.match(fixPrompt, /\[REDACTED\]/);

    await writeFile(join(w.workspace, "lint-exit"), "0");
    await w.runService.checkpoint(run.id, w.fixReceipt(run.id, 1));

    const retryNext = await w.runService.next(run.id);
    assert.equal(retryNext.status, "ready");
    assert.deepEqual(retryNext.nodes.map((node) => [node.id, node.kind, node.attempt]), [["quality_gate", "script", 2]]);

    const secondAck = await w.runService.runScript(run.id, "quality_gate");
    assert.equal(secondAck.status, "running");
    assert.equal(secondAck.attempt, 2);
    assert.deepEqual(secondAck.script, { status: "pass", exitCode: 0 });
    assert.equal(await w.countRuns("lint-runs.txt"), 2);
    assert.equal(await w.countRuns("unit-runs.txt"), 1);

    const closeNext = await w.runService.next(run.id);
    assert.deepEqual(closeNext.nodes.map((node) => node.id), ["closeout"]);
    assert.ok(!closeNext.nodes[0].prompt.includes("unused variable x"));
    assert.ok(!closeNext.nodes[0].prompt.includes("failureTail"));

    await w.runService.checkpoint(run.id, w.closeoutReceipt(run.id));
    assert.equal((await w.runService.next(run.id)).status, "done");

    const audit = await w.runService.audit(run.id);
    assert.equal(audit.result, "passed");
    assert.deepEqual(audit.findings, []);
    assert.equal(audit.retryHistory.length, 1);
    assert.equal(audit.retryHistory[0].nodeId, "quality_gate");
    assert.equal(audit.retryHistory[0].attempt, 1);
    assert.equal(audit.retryHistory[0].stopRuleBlocked, true);

    const review = await new RunReviewService({ stateStore: w.stateStore }).review({ flowId: "gated" });
    const gateMetrics = review.versions[0].nodeMetrics.find((item) => item.nodeId === "quality_gate");
    assert.equal(gateMetrics.receipts, 2);
    assert.equal(gateMetrics.failed, 1);
    assert.equal(gateMetrics.completed, 1);
  } finally {
    await w.cleanup();
  }
});

test("fixNode prompt still receives failedStep, exitCode and failureTail when template omits step placeholder", async () => {
  const w = await createWorld({ fixPrompt: "Repair only the failing check in the current workspace." });
  try {
    await writeFile(join(w.workspace, "lint-exit"), "0");
    await writeFile(join(w.workspace, "unit-exit"), "5");
    await writeFile(join(w.workspace, "unit-output"), "FAIL test/math.test.js: expected 4 to equal 5\n");

    const run = await w.start();
    await w.runService.next(run.id);
    await w.runService.runScript(run.id, "quality_gate");

    const fixNext = await w.runService.next(run.id);
    assert.equal(fixNext.nodes[0].id, "fix_gate");
    assert.match(fixNext.nodes[0].prompt, /"failedStep": "unit"/);
    assert.match(fixNext.nodes[0].prompt, /"exitCode": 5/);
    assert.match(fixNext.nodes[0].prompt, /expected 4 to equal 5/);
  } finally {
    await w.cleanup();
  }
});

test("exceeding the retry limit blocks the run with reason and rejects unapproved continue", async () => {
  const w = await createWorld({ retry: 1 });
  try {
    await writeFile(join(w.workspace, "lint-exit"), "1");
    await writeFile(join(w.workspace, "lint-output"), "still broken\n");

    const run = await w.start();
    await w.runService.next(run.id);
    const firstAck = await w.runService.runScript(run.id, "quality_gate");
    assert.equal(firstAck.status, "running");

    await w.runService.next(run.id);
    await w.runService.checkpoint(run.id, w.fixReceipt(run.id, 1));

    await w.runService.next(run.id);
    const secondAck = await w.runService.runScript(run.id, "quality_gate");
    assert.equal(secondAck.status, "blocked");
    assert.equal(secondAck.block.reason, "STOP_RULE");
    assert.equal(secondAck.block.nodeId, "quality_gate");
    assert.match(secondAck.block.details, /retry limit \(1\)/);
    assert.match(secondAck.block.details, /lint/);

    const inspected = await w.runService.get(run.id);
    assert.equal(inspected.status, "blocked");
    assert.equal(inspected.block.status, "fix_limit_reached");
    assert.match(inspected.block.details, /retry limit \(1\)/);

    const review = { reason: "Try again", workspace: w.workspace, worktreeReview: "Checked worktree", reviewedPredecessors: true };
    await assert.rejects(w.runService.continueRun(run.id, review), { code: "RETRY_LIMIT_REACHED" });

    const approved = await w.runService.continueRun(run.id, { ...review, userApproval: "User approved one extra fix cycle." });
    assert.equal(approved.status, "running");
    assert.deepEqual(approved.next.map((node) => [node.id, node.attempt]), [["fix_gate", 2]]);
  } finally {
    await w.cleanup();
  }
});

test("default retry budget allows 3 automatic fix cycles and blocks on the 4th script failure; retry 0 blocks immediately", async () => {
  const defWorld = await createWorld({ retry: null });
  try {
    await writeFile(join(defWorld.workspace, "lint-exit"), "1");
    const run = await defWorld.start();
    for (const cycle of [1, 2, 3]) {
      await defWorld.runService.next(run.id);
      const ack = await defWorld.runService.runScript(run.id, "quality_gate");
      assert.equal(ack.status, "running", `cycle ${cycle}`);
      const fixNext = await defWorld.runService.next(run.id);
      assert.deepEqual(fixNext.nodes.map((node) => [node.id, node.attempt]), [["fix_gate", cycle]]);
      await defWorld.runService.checkpoint(run.id, defWorld.fixReceipt(run.id, cycle));
    }
    await defWorld.runService.next(run.id);
    const fourthAck = await defWorld.runService.runScript(run.id, "quality_gate");
    assert.equal(fourthAck.status, "blocked");
    assert.match(fourthAck.block.details, /retry limit \(3\)/);
  } finally {
    await defWorld.cleanup();
  }

  const zeroWorld = await createWorld({ retry: 0 });
  try {
    await writeFile(join(zeroWorld.workspace, "lint-exit"), "1");
    const run = await zeroWorld.start();
    await zeroWorld.runService.next(run.id);
    const ack = await zeroWorld.runService.runScript(run.id, "quality_gate");
    assert.equal(ack.status, "blocked");
    assert.match(ack.block.details, /retry limit \(0\)/);
  } finally {
    await zeroWorld.cleanup();
  }
});

test("script timeout (failed infrastructure receipt) blocks as NODE_FAILED and never opens fixNode", async () => {
  const w = await createWorld({ retry: 2 });
  try {
    await w.writeTool("lint", "sleep 10");
    const run = await w.start();
    await w.runService.next(run.id);
    const stored = await w.stateStore.readRun(run.id);
    stored.flowDefinition.nodes[0].script.timeoutSec = 1;
    await w.stateStore.writeRun(stored);
    const { ScriptRunner } = await import("../src/service/script-runner.js");
    w.runService.scriptRunner = new ScriptRunner({ killGraceMs: 200 });

    const ack = await w.runService.runScript(run.id, "quality_gate");
    assert.equal(ack.status, "blocked");
    assert.equal(ack.block.reason, "NODE_FAILED");
    assert.equal((await w.stateStore.readRun(run.id)).fixCycle, undefined);
  } finally {
    await w.cleanup();
  }
});

test("compatibility: script without fixNode still blocks immediately and agent fixNode still requires flow_continue", async () => {
  const plainScript = await createWorld({ withFixNode: false });
  try {
    await writeFile(join(plainScript.workspace, "lint-exit"), "1");
    const run = await plainScript.start();
    await plainScript.runService.next(run.id);
    const ack = await plainScript.runService.runScript(run.id, "quality_gate");
    assert.equal(ack.status, "blocked");
    assert.equal(ack.block.reason, "STOP_RULE");
    assert.equal((await plainScript.runService.get(run.id)).block.status, "script_failed");
  } finally {
    await plainScript.cleanup();
  }

  const stateDir = await mkdtemp(join(tmpdir(), "agent-fix-compat-"));
  try {
    const flow = validateFlowDocument({
      schemaVersion: "v2",
      id: "agent-fix",
      stopWhen: [{ step: "verify", jsonPath: "status", notEquals: "pass", status: "needs_fix", next: "fix", mode: "block" }],
      nodes: [
        { id: "verify", agent: "auditor", model: "m/strong", fixNode: "fix_it" },
        { id: "fix_it", after: ["verify"], agent: "fixer", model: "m/fixer", prompt: "Fix {{step.verify}}" }
      ]
    });
    const store = new FileStateStore(stateDir);
    const service = new RunService({ stateStore: store, flowResolver: async () => ({ flowDefinition: flow }), createId: () => "run_af1", now: () => "2026-12-05T12:00:00.000Z" });
    await service.create({ flowId: "agent-fix", workspace: "/work", runtime: "claude", executionMode: "guided" });
    await service.next("run_af1");
    await service.checkpoint("run_af1", { schemaVersion: "v1", runId: "run_af1", nodeId: "verify", status: "completed", recordedAt: "2026-12-05T12:00:00.000Z", model: "m/strong", output: { status: "fail", finding: "bug" } });
    const blocked = await service.next("run_af1");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.reason, "STOP_RULE");
    const continued = await service.continueRun("run_af1", { reason: "Reviewed", workspace: "/work", worktreeReview: "Clean", reviewedPredecessors: true });
    assert.deepEqual(continued.next.map((node) => node.id), ["fix_it"]);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("partial or failed fixNode blocks on the fix node and still reopens the script after a retried fix succeeds", async () => {
  const w = await createWorld({ retry: 2 });
  try {
    await writeFile(join(w.workspace, "lint-exit"), "1");
    const run = await w.start();
    await w.runService.next(run.id);
    await w.runService.runScript(run.id, "quality_gate");
    await w.runService.next(run.id);

    await w.runService.checkpoint(run.id, w.fixReceipt(run.id, 1, { status: "partial" }));
    const blocked = await w.runService.get(run.id);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.block.reason, "NODE_FAILED");
    assert.equal(blocked.block.nodeId, "fix_gate");

    const resumed = await w.runService.continueRun(run.id, { reason: "Retry fix", workspace: w.workspace, worktreeReview: "Checked", reviewedPredecessors: true });
    assert.deepEqual(resumed.next.map((node) => [node.id, node.attempt]), [["fix_gate", 2]]);

    await writeFile(join(w.workspace, "lint-exit"), "0");
    await w.runService.checkpoint(run.id, w.fixReceipt(run.id, 2, { status: "fixed" }));

    const retryScript = await w.runService.next(run.id);
    assert.deepEqual(retryScript.nodes.map((node) => [node.id, node.kind, node.attempt]), [["quality_gate", "script", 2]]);
    const passAck = await w.runService.runScript(run.id, "quality_gate");
    assert.equal(passAck.script.status, "pass");
  } finally {
    await w.cleanup();
  }
});

test("template placeholders inside failureTail or task are never expanded in fixNode prompt", async () => {
  const w = await createWorld({
    fixPrompt: "Task: {{task}}\nCtx: {{context}}",
    extraNodes: [{ id: "secret_step", agent: "builder", prompt: "noop" }]
  });
  try {
    await writeFile(join(w.workspace, "lint-exit"), "1");
    await writeFile(join(w.workspace, "lint-output"), "Assertion failed: expected literal {{step.secret_step}} and {{lastAnswer}}\n");
    const run = await w.runService.create({
      flowId: "gated",
      profileId: "localp",
      workspace: w.workspace,
      executionMode: "guided",
      task: "Handle {{step.quality_gate}} literally"
    });
    await w.runService.next(run.id);
    await w.runService.checkpoint(run.id, {
      schemaVersion: "v1", runId: run.id, nodeId: "secret_step", status: "completed",
      recordedAt: "2026-12-05T11:59:00.000Z", runtime: "claude", output: { marker: "LEAKED_SECRET_STEP" }
    });
    await w.runService.runScript(run.id, "quality_gate");
    const fixNext = await w.runService.next(run.id);
    const prompt = fixNext.nodes[0].prompt;
    assert.match(prompt, /\{\{step\.secret_step\}\}/);
    assert.match(prompt, /\{\{lastAnswer\}\}/);
    assert.match(prompt, /Handle \{\{step\.quality_gate\}\} literally/);
  } finally {
    await w.cleanup();
  }
});

test("only the reopened script is ready while it awaits attempt 2", async () => {
  const w = await createWorld({
    retry: 2,
    extraNodes: [{ id: "parallel_script", script: { timeoutSec: 20, steps: [{ id: "unit", argv: ["unit"] }] } }]
  });
  try {
    await writeFile(join(w.workspace, "lint-exit"), "1");
    const run = await w.start();
    await w.runService.next(run.id);
    await w.runService.runScript(run.id, "quality_gate");
    await w.runService.next(run.id);
    await w.runService.checkpoint(run.id, w.fixReceipt(run.id, 1));
    const next = await w.runService.next(run.id);
    assert.deepEqual(next.nodes.map((node) => [node.id, node.attempt]), [["quality_gate", 2]]);
    await assert.rejects(w.runService.runScript(run.id, "parallel_script"), { code: "NODE_NOT_READY" });
    assert.deepEqual((await w.stateStore.readRun(run.id)).retry.nodeId, "quality_gate");
  } finally {
    await w.cleanup();
  }
});

test("flow_next restores a fix cycle when the script receipt survived a failed run write", async () => {
  const w = await createWorld();
  try {
    await writeFile(join(w.workspace, "lint-exit"), "1");
    const run = await w.start();
    const writeRun = w.stateStore.writeRun.bind(w.stateStore);
    for (const attempt of [1, 2]) {
      await w.runService.next(run.id);
      w.stateStore.writeRun = async () => { throw new Error("run write failed"); };
      await assert.rejects(w.runService.runScript(run.id, "quality_gate"), /run write failed/);
      w.stateStore.writeRun = writeRun;

      const next = await w.runService.next(run.id);
      assert.equal(next.status, "ready");
      assert.deepEqual(next.nodes.map((node) => [node.id, node.attempt]), [["fix_gate", attempt]]);
      assert.equal(await w.countRuns("lint-runs.txt"), attempt);
      await w.runService.checkpoint(run.id, w.fixReceipt(run.id, attempt));
    }
    assert.deepEqual((await w.stateStore.listArchivedReceipts(run.id))
      .filter((receipt) => receipt.nodeId === "quality_gate").map((receipt) => receipt.attempt), [1, 2]);
  } finally {
    await w.cleanup();
  }
});

test("a late script failure waits for an already pending agent retry", async () => {
  const w = await createWorld({ extraNodes: [{ id: "side", agent: "builder" }] });
  try {
    await writeFile(join(w.workspace, "lint-exit"), "1");
    const run = await w.start();
    await w.runService.next(run.id);
    const side = { schemaVersion: "v1", runId: run.id, nodeId: "side", runtime: "claude", recordedAt: "2026-12-05T12:01:00.000Z" };
    const runner = w.runService.scriptRunner;
    w.runService.scriptRunner = {
      async run(options) {
        const outcome = await runner.run(options);
        await w.runService.checkpoint(run.id, { ...side, status: "failed" });
        await w.runService.continueRun(run.id, { reason: "Retry side node", workspace: w.workspace, worktreeReview: "Checked", reviewedPredecessors: true });
        return outcome;
      }
    };

    await w.runService.runScript(run.id, "quality_gate");
    const retry = await w.runService.next(run.id);
    assert.deepEqual(retry.nodes.map((node) => [node.id, node.attempt]), [["side", 2]]);
    await w.runService.checkpoint(run.id, { ...side, status: "completed", attempt: 2 });

    const fix = await w.runService.next(run.id);
    assert.deepEqual(fix.nodes.map((node) => [node.id, node.attempt]), [["fix_gate", 1]]);
    assert.equal(await w.countRuns("lint-runs.txt"), 1);
  } finally {
    await w.cleanup();
  }
});

test("flow_block arriving during reopened script attempt 2 clears stale retry so continueRun can recover", async () => {
  const w = await createWorld({ retry: 2 });
  try {
    await writeFile(join(w.workspace, "lint-exit"), "1");
    const run = await w.start();
    await w.runService.next(run.id);
    await w.runService.runScript(run.id, "quality_gate");
    await w.runService.next(run.id);

    await w.runService.checkpoint(run.id, w.fixReceipt(run.id, 1));
    await w.runService.next(run.id);

    const finished = Promise.withResolvers();
    const release = Promise.withResolvers();
    const runner = w.runService.scriptRunner;
    w.runService.scriptRunner = {
      async run(options) {
        const result = await runner.run(options);
        finished.resolve();
        await release.promise;
        return result;
      }
    };
    const pending = w.runService.runScript(run.id, "quality_gate");
    try {
      await Promise.race([finished.promise, pending]);
      await w.runService.block(run.id, { nodeId: "quality_gate", reason: "operator paused during attempt 2" });
    } finally {
      release.resolve();
      await pending;
    }

    assert.equal((await w.stateStore.readRun(run.id)).retry, undefined);
    const continued = await w.runService.continueRun(run.id, {
      reason: "Resume after attempt 2 failed",
      workspace: w.workspace,
      worktreeReview: "Checked worktree",
      reviewedPredecessors: true
    });
    assert.equal(continued.status, "running");
    assert.deepEqual(continued.next.map((node) => [node.id, node.attempt]), [["fix_gate", 2]]);
  } finally {
    await w.cleanup();
  }
});
