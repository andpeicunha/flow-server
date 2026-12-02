import assert from "node:assert/strict";
import test from "node:test";
import { planFlowNext } from "../src/service/flow-scheduler.js";
import { RunService } from "../src/service/run-service.js";

const flow = {
  schemaVersion: "v2", id: "task-flow", title: "Task flow",
  stopWhen: [{ step: "intake", jsonPath: "decision", notEquals: "continue", status: "needs_confirmation", next: "ask the developer" }],
  nodes: [
    { id: "intake", agent: "oracle", model: "provider/fast", variant: "low", executor: "cli-session", skills: ["intake-skill"], prompt: "Classify {{task}}" },
    { id: "feature_work", after: ["intake"], when: { step: "intake", jsonPath: "branch", in: ["feature"] }, agent: "builder", model: "provider/strong", effort: "medium", skills: ["build-skill"], constraints: ["stay in scope"], prompt: "Task: {{task}}\nIntake: {{step.intake}}", output: "Return a concise result" },
    { id: "bug_work", after: ["intake"], when: { step: "intake", jsonPath: "branch", in: ["bug"] }, agent: "fixer", effort: "custom-effort-mode", skills: Array.from({ length: 40 }, (_value, index) => `skill-${index}`), prompt: "Fix the bug" }
  ]
};

const completed = (nodeId, output) => ({ schemaVersion: "v1", runId: "run_test", nodeId, status: "completed", recordedAt: "2026-01-01T00:00:00.000Z", output });

test("flow scheduler returns configured node guidance and marks conditional branches skipped", () => {
  const result = planFlowNext(flow, { task: "Add a field" }, [completed("intake", { decision: "continue", branch: "feature" })]);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.nodes.map(({ id }) => id), ["feature_work"]);
  assert.equal(result.nodes[0].agent, "builder");
  assert.equal(result.nodes[0].model, "provider/strong");
  assert.equal(result.nodes[0].effort, "medium");
  assert.deepEqual(result.nodes[0].skills, ["build-skill"]);
  assert.match(result.nodes[0].prompt, /Task: Add a field/);
  assert.match(result.nodes[0].prompt, /\"branch\": \"feature\"/);
  assert.deepEqual(result.skipped.map(({ nodeId }) => nodeId), ["bug_work"]);
});

test("flow scheduler blocks missing conditional output and honors stop rules", () => {
  const missing = planFlowNext(flow, { task: "task" }, [completed("intake", { decision: "continue" })]);
  assert.equal(missing.status, "blocked");
  assert.equal(missing.reason, "CONDITION_OUTPUT_MISSING");

  const stopped = planFlowNext(flow, { task: "task" }, [completed("intake", { decision: "blocked", branch: "feature" })]);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.stop.status, "needs_confirmation");
});

test("stopWhen mode block returns a resolvable block while the default remains terminal", () => {
  const base = { id: "rule-flow", nodes: [{ id: "check" }, { id: "closeout", after: ["check"] }] };
  const rule = { step: "check", jsonPath: "status", notEquals: "pass", status: "needs_validation_resolution", next: "fix tests" };
  const failedCheck = [completed("check", { status: "FAIL" })];
  assert.deepEqual(planFlowNext({ ...base, stopWhen: [{ ...rule, mode: "block" }] }, {}, failedCheck), {
    status: "blocked", reason: "STOP_RULE", nodeId: "check",
    block: { nodeId: "check", status: "needs_validation_resolution", next: "fix tests" }
  });
  assert.equal(planFlowNext({ ...base, stopWhen: [rule] }, {}, failedCheck).status, "stopped");
});

test("conditional skips satisfy joins and context carries completed node outputs", () => {
  const branching = {
    nodes: [
      { id: "intake" },
      { id: "backend", after: ["intake"], when: { step: "intake", jsonPath: "target", in: ["backend"] } },
      { id: "frontend", after: ["intake"], when: { step: "intake", jsonPath: "target", in: ["frontend"] } },
      { id: "validate", after: ["backend", "frontend"], prompt: "Context: {{context}}\nLatest: {{lastAnswer}}" }
    ]
  };
  const result = planFlowNext(branching, {}, [completed("intake", { target: "backend" }), completed("backend", { status: "pass" })]);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.nodes.map(({ id }) => id), ["validate"]);
  assert.match(result.nodes[0].prompt, /## intake/);
  assert.match(result.nodes[0].prompt, /## backend/);
  assert.match(result.nodes[0].prompt, /"status": "pass"/);
  assert.deepEqual(result.skipped.map(({ nodeId }) => nodeId), ["frontend"]);
});

test("real SDD branch comparisons ignore case and skipped branches do not trigger stop rules", () => {
  const branching = {
    stopWhen: [
      { step: "backend", jsonPath: "status", notEquals: "pass", status: "backend_failed", next: "fix backend" },
      { step: "frontend", jsonPath: "status", notEquals: "pass", status: "frontend_failed", next: "fix frontend" }
    ],
    nodes: [
      { id: "execution_mode" },
      { id: "backend", after: ["execution_mode"], when: { step: "execution_mode", jsonPath: "runBranch", in: ["backend"] } },
      { id: "frontend", after: ["execution_mode"], when: { step: "execution_mode", jsonPath: "runBranch", in: ["frontend"] } },
      { id: "implementation_validation", after: ["backend", "frontend"] }
    ]
  };
  const intake = completed("execution_mode", { runBranch: "BACKEND" });
  const first = planFlowNext(branching, {}, [intake]);
  assert.equal(first.status, "ready");
  assert.deepEqual(first.nodes.map(({ id }) => id), ["backend"]);
  assert.deepEqual(first.skipped.map(({ nodeId }) => nodeId), ["frontend"]);
  const afterImplementation = planFlowNext(branching, {}, [intake, completed("backend", { status: "PASS" }), { nodeId: "frontend", status: "skipped" }]);
  assert.equal(afterImplementation.status, "ready");
  assert.deepEqual(afterImplementation.nodes.map(({ id }) => id), ["implementation_validation"]);
});

test("RunService persists deterministic skipped-node receipts before returning ready work", async () => {
  let run;
  const receipts = new Map();
  const stateStore = {
    writeRun: async (value) => { run = value; },
    readRun: async () => run,
    listReceipts: async () => [...receipts.values()],
    writeReceipt: async (receipt) => { receipts.set(receipt.nodeId, receipt); }
  };
  const service = new RunService({ stateStore, flowResolver: async () => ({ profileId: "personal", flowSourceId: "personal", flowDefinition: flow }), createId: () => "run_test", now: () => "2026-01-01T00:00:00.000Z" });
  await service.create({ flowId: flow.id, profileId: "personal", workspace: "/workspace", runtime: "codex", executionMode: "guided" });
  assert.equal(run.status, "created");
  receipts.set("intake", completed("intake", { decision: "continue", branch: "feature" }));
  const next = await service.next("run_test");
  assert.equal(next.status, "ready");
  assert.deepEqual(next.skipped, ["bug_work"]);
  assert.equal(receipts.get("bug_work").status, "skipped");
  assert.equal(receipts.get("bug_work").agent, undefined);
  assert.equal(receipts.get("bug_work").skills, undefined);
  assert.equal(next.nodes[0].agent, "builder");
});

test("RunService starts on first next, completes when all nodes are done, and holds pause", async () => {
  let run;
  const receipts = new Map();
  const stateStore = {
    writeRun: async (value) => { run = value; },
    readRun: async () => run,
    listReceipts: async () => [...receipts.values()],
    writeReceipt: async (receipt) => { receipts.set(receipt.nodeId, receipt); }
  };
  const service = new RunService({ stateStore, flowResolver: async () => ({ flowDefinition: { id: "single", nodes: [{ id: "work" }] } }), createId: () => "run_test", now: () => "2026-01-01T00:00:00.000Z" });
  await service.create({ flowId: "single", workspace: "/workspace", runtime: "codex", executionMode: "guided", task: "Do the work" });
  assert.equal(run.task, "Do the work");
  assert.equal((await service.next("run_test")).status, "ready");
  assert.equal(run.status, "running");
  await service.transition("run_test", "pause");
  assert.equal((await service.next("run_test")).reason, "RUN_PAUSED");
  await assert.rejects(service.checkpoint("run_test", { schemaVersion: "v1", runId: "run_test", nodeId: "work", status: "completed", recordedAt: "2026-01-01T00:00:00.000Z" }), { code: "RUN_PAUSED" });
  await service.transition("run_test", "resume");
  await service.checkpoint("run_test", { schemaVersion: "v1", runId: "run_test", nodeId: "work", status: "completed", recordedAt: "2026-01-01T00:00:00.000Z" });
  assert.equal((await service.next("run_test")).status, "done");
  assert.equal(run.status, "completed");
});

test("RunService rejects receipts for nodes that bypass dependencies or conditions", async () => {
  let run;
  const receipts = new Map();
  const stateStore = {
    writeRun: async (value) => { run = value; },
    readRun: async () => run,
    listReceipts: async () => [...receipts.values()],
    writeReceipt: async (receipt) => { receipts.set(receipt.nodeId, receipt); }
  };
  const service = new RunService({ stateStore, flowResolver: async () => ({ profileId: "personal", flowSourceId: "personal", flowDefinition: flow }), createId: () => "run_test", now: () => "2026-01-01T00:00:00.000Z" });
  await service.create({ flowId: flow.id, profileId: "personal", workspace: "/workspace", runtime: "codex", executionMode: "guided" });
  const outOfOrder = { schemaVersion: "v1", runId: "run_test", nodeId: "feature_work", status: "completed", recordedAt: "2026-01-01T00:00:00.000Z" };
  await assert.rejects(service.checkpoint("run_test", outOfOrder), (error) => error.code === "NODE_NOT_READY");
  const skipped = { ...outOfOrder, nodeId: "intake", status: "skipped" };
  await assert.rejects(service.checkpoint("run_test", skipped), (error) => error.code === "SCHEDULER_OWNS_SKIPS");
});

test("guided runs require configured model and effort evidence before completing a node", async () => {
  let run;
  const receipts = new Map();
  const stateStore = {
    writeRun: async (value) => { run = value; },
    readRun: async () => run,
    listReceipts: async () => [...receipts.values()],
    writeReceipt: async (receipt) => { receipts.set(receipt.nodeId, receipt); }
  };
  const service = new RunService({ stateStore, flowResolver: async () => ({ flowDefinition: { id: "model-flow", nodes: [{ id: "work", model: "openai/gpt-6-luna", variant: "low" }] } }), createId: () => "run_model", now: () => "2026-01-01T00:00:00.000Z" });
  await service.create({ flowId: "model-flow", workspace: "/workspace", runtime: "codex", executionMode: "guided" });
  await service.next("run_model");
  const receipt = { schemaVersion: "v1", runId: "run_model", nodeId: "work", status: "completed", recordedAt: "2026-01-01T00:00:00.000Z" };
  await assert.rejects(service.checkpoint("run_model", receipt), { code: "NODE_MODEL_MISMATCH" });
  await assert.rejects(service.checkpoint("run_model", { ...receipt, model: "gpt-6.1-terra", effort: "low" }), { code: "NODE_MODEL_MISMATCH" });
  await assert.rejects(service.checkpoint("run_model", { ...receipt, model: "gpt-6-luna", effort: "medium" }), { code: "NODE_EFFORT_MISMATCH" });
  await service.checkpoint("run_model", { ...receipt, model: "gpt-6-luna", effort: "low" });
  assert.equal((await service.next("run_model")).status, "done");
});

test("run audit reports incomplete evidence and accepts scheduler-skipped nodes", async () => {
  let run = { id: "run_test", flowId: "audit-flow", status: "running", flowDefinition: { nodes: [{ id: "optional" }] } };
  const receipts = new Map();
  const service = new RunService({ stateStore: { readRun: async () => run, listReceipts: async () => [...receipts.values()] } });
  const active = await service.audit("run_test");
  assert.equal(active.result, "incomplete");
  assert.deepEqual(active.findings.map(({ code }) => code), ["NODE_EVIDENCE_MISSING", "RUN_INCOMPLETE"]);
  run = { ...run, status: "completed" };
  receipts.set("optional", { nodeId: "optional", status: "skipped" });
  assert.deepEqual(await service.audit("run_test"), { schemaVersion: "v1", runId: "run_test", result: "passed", findings: [] });
});

test("script nodes are scheduled as kind script without agent, prompt, argv or steps", () => {
  const scripted = { schemaVersion: "v2", id: "sf", nodes: [
    { id: "check", script: { timeoutSec: 10, steps: [{ id: "unit", argv: ["npm", "run", "test"] }] } },
    { id: "agentic", after: ["check"], agent: "builder", prompt: "go" }
  ] };
  const result = planFlowNext(scripted, { task: "t" }, []);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.nodes.map(({ id, kind }) => [id, kind]), [["check", "script"]]);
  for (const key of ["agent", "prompt", "model", "script", "argv", "steps", "skills", "mcps"]) assert.equal(Object.hasOwn(result.nodes[0], key), false, key);
  assert.ok(!JSON.stringify(result).includes("npm"));
  const after = planFlowNext(scripted, { task: "t" }, [{ ...completed("check", { status: "pass", exitCode: 0 }) }]);
  assert.equal(after.nodes[0].kind, undefined);
  assert.equal(after.nodes[0].agent, "builder");
});

test("a completed script receipt with output.status fail blocks implicitly; pass does not; explicit stopWhen still wins", () => {
  const nodes = [{ id: "check", script: { timeoutSec: 10, steps: [{ id: "unit", argv: ["unit"] }] } }, { id: "next", after: ["check"] }];
  const base = { schemaVersion: "v2", id: "sf", nodes };
  assert.deepEqual(planFlowNext(base, {}, [completed("check", { status: "fail", exitCode: 1 })]), {
    status: "blocked", reason: "STOP_RULE", nodeId: "check", block: { nodeId: "check", status: "script_failed", next: "Fix the cause, then call flow_continue to retry the script node." }
  });
  assert.equal(planFlowNext(base, {}, [completed("check", { status: "pass", exitCode: 0 })]).status, "ready");
  const withStop = { ...base, stopWhen: [{ step: "check", jsonPath: "status", equals: "fail", status: "needs_fix", next: "fix", mode: "stop" }] };
  assert.equal(planFlowNext(withStop, {}, [completed("check", { status: "fail", exitCode: 1 })]).status, "stopped");
  const agentFail = { ...base, nodes: [{ id: "check" }, { id: "next", after: ["check"] }] };
  assert.equal(planFlowNext(agentFail, {}, [completed("check", { status: "fail" })]).status, "ready");
});

const fixFlow = {
  schemaVersion: "v2", id: "fix-plan",
  stopWhen: [{ step: "independent_verify", jsonPath: "status", notEquals: "pass", status: "needs_fix", next: "fix it", mode: "block" }],
  nodes: [
    { id: "build" },
    { id: "independent_verify", after: ["build"], fixNode: "fix_findings", model: "m/strong", retryModel: "m/cheap" },
    { id: "fix_findings", after: ["independent_verify"], model: "m/cheap", prompt: "Fix: {{step.independent_verify}}" },
    { id: "closeout", after: ["independent_verify"] }
  ]
};
const rcp = (nodeId, output, attempt = 1) => ({ ...completed(nodeId, output), attempt });
const cycle = { verifyNodeId: "independent_verify", fixNodeId: "fix_findings", verifyAttempt: 1, fixAttempt: 1 };

test("fix node is never ready in the static plan and done closes without its receipt", () => {
  const first = planFlowNext(fixFlow, {}, [rcp("build", {})]);
  assert.deepEqual(first.nodes.map((node) => node.id), ["independent_verify"]);
  const passed = planFlowNext(fixFlow, {}, [rcp("build", {}), rcp("independent_verify", { status: "pass" })]);
  assert.deepEqual(passed.nodes.map((node) => node.id), ["closeout"]);
  const done = planFlowNext(fixFlow, {}, [rcp("build", {}), rcp("independent_verify", { status: "pass" }), rcp("closeout", {})]);
  assert.equal(done.status, "done");
});

test("flows without fixNode keep the same done and blocked behavior", () => {
  const plain = { id: "plain", nodes: [{ id: "a" }, { id: "b", after: ["a"] }] };
  assert.equal(planFlowNext(plain, {}, [rcp("a", {})]).nodes[0].id, "b");
  assert.equal(planFlowNext(plain, {}, [rcp("a", {}), rcp("b", {})]).status, "done");
});

test("a pending fix cycle offers only the fix node, ignores the verify stop rule and never reports done", () => {
  const receipts = [rcp("build", {}), rcp("independent_verify", { status: "fail" })];
  assert.equal(planFlowNext(fixFlow, {}, receipts).reason, "STOP_RULE");
  const pending = planFlowNext(fixFlow, { fixCycle: cycle }, receipts);
  assert.equal(pending.status, "ready");
  assert.deepEqual(pending.nodes.map((node) => node.id), ["fix_findings"]);
  assert.match(pending.nodes[0].prompt, /"?status"?: "fail"/);
  assert.equal(pending.nodes[0].model, "m/cheap");
  const noFixReceiptButAllElseDone = planFlowNext(fixFlow, { fixCycle: cycle }, [...receipts, rcp("closeout", {})]);
  assert.notEqual(noFixReceiptButAllElseDone.status, "done");
});

test("a pending cycle with a recorded fix receipt does not close the run", () => {
  const result = planFlowNext(fixFlow, { fixCycle: cycle }, [rcp("build", {}), rcp("independent_verify", { status: "pass" }), rcp("fix_findings", { status: "fixed" }), rcp("closeout", {})]);
  assert.notEqual(result.status, "done");
  assert.notEqual(result.status, "ready");
});

test("audit of a passing run that never opened the fix node has no NODE_EVIDENCE_MISSING", async () => {
  const run = { id: "run_fix", status: "completed", flowDefinition: fixFlow };
  const receipts = ["build", "independent_verify", "closeout"].map((nodeId) => rcp(nodeId, { status: "pass" }));
  const service = new RunService({ stateStore: { readRun: async () => run, listReceipts: async () => receipts } });
  service.get = async () => run;
  const audit = await service.audit("run_fix");
  assert.equal(audit.result, "passed");
  assert.deepEqual(audit.findings, []);
});
