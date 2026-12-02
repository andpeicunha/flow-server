import assert from "node:assert/strict";
import test from "node:test";
import { validateFlowDocument } from "../src/core/flow-document.js";

const script = { timeoutSec: 30, steps: [{ id: "unit", argv: ["npm", "run", "test"] }] };
const base = () => [
  { id: "build", model: "m/strong" },
  { id: "independent_verify", after: ["build"], model: "m/strong", retryModel: "m/cheap", retry: 2, fixNode: "fix_findings" },
  { id: "fix_findings", after: ["independent_verify"], model: "m/cheap", retry: 1 },
  { id: "closeout", after: ["independent_verify"] }
];
const doc = (nodes = base(), schemaVersion = "v2") => ({ schemaVersion, id: "fix-flow", nodes });
const edit = (id, patch) => base().map((node) => node.id === id ? { ...node, ...patch } : node);
const invalid = (value, label) => assert.throws(() => validateFlowDocument(value), { code: "INVALID_FLOW_DOCUMENT" }, label);

test("fixNode accepts a valid agent fix node on a v2 verify node", () => {
  const parsed = validateFlowDocument(doc());
  assert.equal(parsed.nodes[1].fixNode, "fix_findings");
});

test("fixNode rejects a missing target, self reference, script target and non-string value", () => {
  invalid(doc(edit("independent_verify", { fixNode: "nope" })), "missing");
  invalid(doc(edit("independent_verify", { fixNode: "independent_verify" })), "self");
  invalid(doc(edit("independent_verify", { fixNode: 7 })), "number");
  invalid(doc([...base().filter((node) => node.id !== "fix_findings"), { id: "fix_findings", script }]), "script target");
});

test("fixNode rejects cycles and a fix node that itself declares fixNode or a condition", () => {
  invalid(doc(edit("independent_verify", { after: ["fix_findings"] })), "verify depends on fix");
  invalid(doc(edit("fix_findings", { after: ["closeout"] })), "fix waits on a descendant of verify");
  invalid(doc(edit("fix_findings", { fixNode: "closeout" })), "fix has fixNode");
  invalid(doc(edit("fix_findings", { when: { step: "independent_verify", jsonPath: "status", equals: "fail" } })), "fix has when");
});

test("fixNode rejects any other node that depends on or is conditioned by the fix node", () => {
  invalid(doc(edit("closeout", { after: ["fix_findings"] })), "after");
  invalid(doc(edit("closeout", { after: undefined, dependsOn: ["fix_findings"] })), "dependsOn");
  invalid(doc([...base(), { id: "tail", after: ["closeout", "fix_findings"], when: { step: "fix_findings", jsonPath: "status", equals: "fixed" } }]), "when");
});

test("fixNode is one-to-one and v2 only", () => {
  invalid(doc([...base(), { id: "second_verify", after: ["closeout"], fixNode: "fix_findings" }]), "shared fix");
  invalid(doc(base(), "v1"), "v1");
});

// ---- Fix cycle (real FileStateStore) ----
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStateStore } from "../src/core/state-store.js";
import { RunService } from "../src/service/run-service.js";
import { RunReviewService } from "../src/service/run-review-service.js";

const now = "2026-12-01T12:00:00Z";
const ws = "/work/fix";
const runId = "run_fix";
const V = "independent_verify";
const F = "fix_findings";
const fixSchema = { type: "object", required: ["status"], properties: { status: { enum: ["fixed", "partial", "blocked"] } } };
const fixFlow = (verifyExtra = {}) => ({ schemaVersion: "v2", id: "fix-flow",
  stopWhen: [{ step: V, jsonPath: "status", notEquals: "pass", status: "needs_fix", next: "fix the findings", mode: "block" }],
  nodes: [
    { id: "build" },
    { id: V, after: ["build"], model: "m/strong", retryModel: "m/cheap", retry: 2, fixNode: F, ...verifyExtra },
    { id: F, after: [V], model: "m/fixer", retryModel: "m/fixer-retry", retry: 1, outputSchema: fixSchema, prompt: "Fix these findings:\n{{step.independent_verify}}" },
    { id: "closeout", after: [V] }
  ] });
const rc = (nodeId, status, attempt = 1, model, output) => ({ schemaVersion: "v1", runId, nodeId, status, recordedAt: now, attempt, ...(model ? { model } : {}), ...(output ? { output } : {}) });
const verifyRc = (attempt, model, output) => rc(V, "completed", attempt, model, output);
const fixRc = (attempt, output = { status: "fixed" }, status = "completed", model = "m/fixer") => rc(F, status, attempt, model, output);
const cont = { reason: "Reviewed the findings.", workspace: ws, worktreeReview: "Checked the pinned worktree.", reviewedPredecessors: true };

async function setup({ flow = fixFlow(), store: wrap } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "fix-node-"));
  const real = new FileStateStore(directory);
  const store = wrap ? wrap(real) : real;
  const service = new RunService({ stateStore: store, flowResolver: async () => ({ flowDefinition: flow }), createId: () => runId, now: () => now });
  await service.create({ flowId: flow.id, workspace: ws, runtime: "codex", executionMode: "guided" });
  await service.next(runId);
  await service.checkpoint(runId, rc("build", "completed"));
  return { directory, store: real, service, flow };
}
const verifyFails = async (service, attempt = 1, model = "m/strong", status = "fail") => {
  await service.checkpoint(runId, verifyRc(attempt, model, { status, finding: `finding ${attempt}` }));
  assert.equal((await service.next(runId)).reason, "STOP_RULE");
};
const withTemp = (body) => async () => {
  const context = await setup();
  try { await body(context); } finally { await rm(context.directory, { recursive: true, force: true }); }
};
const attempts = async (store) => (await store.listArchivedReceipts(runId)).map((item) => `${item.nodeId}:${item.attempt}`);

test("continue after a failed verify opens the fix node, not the verify, and keeps the FAIL receipt live", withTemp(async ({ service, store }) => {
  await verifyFails(service);
  const continued = await service.continueRun(runId, cont);
  assert.equal(continued.status, "running");
  assert.deepEqual(continued.next.map((node) => [node.id, node.attempt, node.model]), [[F, 1, "m/fixer"]]);
  assert.deepEqual(await attempts(store), []);
  assert.equal((await store.listReceipts(runId)).find((item) => item.nodeId === V).output.status, "fail");
  const next = await service.next(runId);
  assert.deepEqual(next.nodes.map((node) => node.id), [F]);
  assert.match(next.nodes[0].prompt, /finding 1/);
  assert.equal(next.nodes[0].model, "m/fixer");
  assert.equal((await service.get(runId)).fixCycle, undefined);
}));

test("fix checkpoint archives the verify, opens verify attempt 2 with retryModel in a single writeRun", async () => {
  let writes = 0;
  const { directory, store, service } = await setup({ store: (real) => new Proxy(real, { get: (target, key) => key === "writeRun" ? async (run) => { writes += 1; return target.writeRun(run); } : target[key]?.bind?.(target) ?? target[key] }) });
  try {
    await verifyFails(service);
    await service.continueRun(runId, cont);
    const before = writes;
    await service.checkpoint(runId, fixRc(1));
    assert.equal(writes - before, 1);
    assert.deepEqual(await attempts(store), [`${V}:1`]);
    const next = await service.next(runId);
    assert.deepEqual(next.nodes.map((node) => [node.id, node.attempt, node.model]), [[V, 2, "m/cheap"]]);
    await assert.rejects(service.checkpoint(runId, verifyRc(1, "m/strong", { status: "pass" })), { code: "RETRY_ATTEMPT_REQUIRED" });
    await service.checkpoint(runId, verifyRc(2, "m/cheap", { status: "pass" }));
    await service.checkpoint(runId, rc("closeout", "completed"));
    assert.equal((await service.next(runId)).status, "done");
    const audit = await service.audit(runId);
    assert.equal(audit.result, "passed");
    assert.deepEqual(audit.retryHistory.map((item) => `${item.nodeId}:${item.attempt}`), [`${V}:1`]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("two cycles archive verify and fix correctly and fix 1 is never overwritten; fix does not use verify retries", withTemp(async ({ service, store }) => {
  await verifyFails(service);
  await service.continueRun(runId, cont);
  await service.checkpoint(runId, fixRc(1, { status: "fixed", note: "first" }));
  await service.next(runId);
  await verifyFails(service, 2, "m/cheap");
  const second = await service.continueRun(runId, { ...cont, reason: "Second review." });
  assert.deepEqual(second.next.map((node) => [node.id, node.attempt]), [[F, 2]]);
  assert.deepEqual(await attempts(store), [`${V}:1`]);
  await service.checkpoint(runId, fixRc(2, { status: "fixed", note: "second" }));
  assert.deepEqual(await attempts(store), [`${F}:1`, `${V}:1`, `${V}:2`]);
  const archivedFix = (await store.listArchivedReceipts(runId)).find((item) => item.nodeId === F);
  assert.equal(archivedFix.output.note, "first");
  assert.equal((await store.listReceipts(runId)).find((item) => item.nodeId === F).output.note, "second");
  assert.equal((await service.next(runId)).nodes[0].attempt, 3);
  await service.checkpoint(runId, verifyRc(3, "m/cheap", { status: "pass" }));
  await service.checkpoint(runId, rc("closeout", "completed"));
  assert.equal((await service.next(runId)).status, "done");
  const audit = await service.audit(runId);
  assert.equal(audit.result, "passed");
  assert.deepEqual(audit.retryHistory.map((item) => `${item.nodeId}:${item.attempt}`), [`${F}:1`, `${V}:1`, `${V}:2`]);
  const report = await new RunReviewService({ stateStore: store }).review({ flowId: "fix-flow" });
  const metrics = Object.fromEntries(report.versions[0].nodeMetrics.map((item) => [item.nodeId, item]));
  assert.equal(metrics[F].receipts, 2);
  assert.equal(metrics[V].receipts, 3);
  assert.equal(report.versions[0].runEvidence[0].completeness, "complete");
}));

test("the third failed verify hits RETRY_LIMIT_REACHED without fix or archive; approval opens the fix and is recorded", withTemp(async ({ service, store }) => {
  for (const attempt of [1, 2]) {
    await verifyFails(service, attempt, attempt === 1 ? "m/strong" : "m/cheap");
    await service.continueRun(runId, cont);
    await service.checkpoint(runId, fixRc(attempt));
    await service.next(runId);
  }
  await verifyFails(service, 3, "m/cheap");
  const archivedBefore = await attempts(store);
  await assert.rejects(service.continueRun(runId, cont), { code: "RETRY_LIMIT_REACHED" });
  assert.deepEqual(await attempts(store), archivedBefore);
  assert.equal((await service.get(runId)).status, "blocked");
  await assert.rejects(service.continueRun(runId, { ...cont, userApproval: "  " }), { code: "INVALID_RETRY_APPROVAL" });
  const approved = await service.continueRun(runId, { ...cont, userApproval: "User approved a fourth attempt." });
  assert.deepEqual(approved.next.map((node) => node.id), [F]);
  await service.checkpoint(runId, fixRc(3));
  const audit = await service.audit(runId);
  const third = audit.retryHistory.find((item) => item.nodeId === V && item.attempt === 3);
  assert.equal(third.userApproval, "User approved a fourth attempt.");
  assert.equal((await service.next(runId)).nodes[0].attempt, 4);
}));

test("blocked and blocked_env verify results use the existing verify retry path and never open the fix", async () => {
  for (const status of ["blocked", "blocked_env"]) {
    const { directory, service, store } = await setup();
    try {
      await verifyFails(service, 1, "m/strong", status);
      const continued = await service.continueRun(runId, cont);
      assert.deepEqual(continued.next.map((node) => [node.id, node.attempt]), [[V, 2]], status);
      assert.deepEqual(await attempts(store), [`${V}:1`], status);
      await assert.rejects(service.checkpoint(runId, fixRc(1)), { code: /RETRY_ATTEMPT_REQUIRED/ }, status);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test("fix checkpoint guardrails: validation, outside the cycle, wrong attempt, wrong model, verify with fix pending", withTemp(async ({ service }) => {
  await assert.rejects(service.checkpoint(runId, fixRc(1)), { code: "NODE_NOT_READY" });
  await verifyFails(service);
  await service.continueRun(runId, cont);
  await assert.rejects(service.checkpoint(runId, { ...fixRc(1), validation: { mode: "deterministic", result: "passed" } }), { code: "INVALID_RECEIPT" });
  await assert.rejects(service.checkpoint(runId, verifyRc(2, "m/cheap", { status: "pass" })), { code: "RETRY_ATTEMPT_REQUIRED" });
  await assert.rejects(service.checkpoint(runId, rc("closeout", "completed")), { code: "RETRY_ATTEMPT_REQUIRED" });
  await assert.rejects(service.checkpoint(runId, fixRc(2)), { code: "RETRY_ATTEMPT_REQUIRED" });
  await assert.rejects(service.checkpoint(runId, fixRc(1, { status: "fixed" }, "completed", "m/fixer-retry")), { code: "NODE_MODEL_MISMATCH" });
  await assert.rejects(service.checkpoint(runId, fixRc(1, { status: "weird" })), { code: "OUTPUT_SCHEMA_MISMATCH" });
}));

test("a duplicate continue with a pending fix is rejected without a second archive", withTemp(async ({ service, store }) => {
  await verifyFails(service);
  await service.continueRun(runId, cont);
  await assert.rejects(service.continueRun(runId, cont), { code: "RUN_NOT_BLOCKED" });
  assert.deepEqual(await attempts(store), []);
}));

test("a failed fix blocks as NODE_FAILED, retries within retry:1, then the verify still reopens", withTemp(async ({ service, store }) => {
  await verifyFails(service);
  await service.continueRun(runId, cont);
  await service.checkpoint(runId, fixRc(1, undefined, "failed"));
  assert.equal((await service.get(runId)).block.reason, "NODE_FAILED");
  assert.equal((await service.next(runId)).nodeId, F);
  const continued = await service.continueRun(runId, cont);
  assert.deepEqual(continued.next.map((node) => [node.id, node.attempt, node.model]), [[F, 2, "m/fixer-retry"]]);
  assert.deepEqual(await attempts(store), [`${F}:1`]);
  await assert.rejects(service.checkpoint(runId, fixRc(2, { status: "fixed" }, "completed", "m/fixer")), { code: "NODE_MODEL_MISMATCH" });
  await service.checkpoint(runId, fixRc(2, { status: "fixed" }, "completed", "m/fixer-retry"));
  assert.deepEqual(await attempts(store), [`${F}:1`, `${V}:1`]);
  assert.deepEqual((await service.next(runId)).nodes.map((node) => [node.id, node.attempt, node.model]), [[V, 2, "m/cheap"]]);
}));

test("a second failed fix attempt needs user approval (retry:1)", withTemp(async ({ service }) => {
  await verifyFails(service);
  await service.continueRun(runId, cont);
  await service.checkpoint(runId, fixRc(1, undefined, "failed"));
  await service.continueRun(runId, cont);
  await service.checkpoint(runId, fixRc(2, undefined, "failed", "m/fixer-retry"));
  await assert.rejects(service.continueRun(runId, cont), { code: "RETRY_LIMIT_REACHED" });
  const approved = await service.continueRun(runId, { ...cont, userApproval: "Try once more." });
  assert.deepEqual(approved.next.map((node) => [node.id, node.attempt]), [[F, 3]]);
}));

test("fix status partial or blocked does not reopen the verify and preserves the fix receipt", async () => {
  for (const status of ["partial", "blocked"]) {
    const { directory, service, store } = await setup();
    try {
      await verifyFails(service);
      await service.continueRun(runId, cont);
      await service.checkpoint(runId, fixRc(1, { status }));
      const run = await service.get(runId);
      assert.equal(run.status, "blocked", status);
      assert.equal(run.block.reason, "NODE_FAILED", status);
      assert.equal(run.block.nodeId, F, status);
      const live = (await store.listReceipts(runId)).find((item) => item.nodeId === F);
      assert.equal(live.status, "failed", status);
      assert.equal(live.output.status, status, status);
      assert.deepEqual(await attempts(store), [], status);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test("flow_block on the pending fix keeps the cycle and continue offers the fix again", withTemp(async ({ service }) => {
  await verifyFails(service);
  await service.continueRun(runId, cont);
  await service.block(runId, { nodeId: F, reason: "Provider rate limit.", reasonCode: "RATE_LIMIT" });
  const continued = await service.continueRun(runId, cont);
  assert.deepEqual(continued.next.map((node) => [node.id, node.attempt]), [[F, 1]]);
  await service.checkpoint(runId, fixRc(1));
  assert.deepEqual((await service.next(runId)).nodes.map((node) => [node.id, node.attempt]), [[V, 2]]);
}));

test("flow_next with a live fix receipt from an earlier cycle keeps the next cycle pending", withTemp(async ({ service, store }) => {
  await verifyFails(service);
  await service.continueRun(runId, cont);
  await service.checkpoint(runId, fixRc(1));
  await service.next(runId);
  await verifyFails(service, 2, "m/cheap");
  await service.continueRun(runId, cont);
  assert.equal((await store.listReceipts(runId)).find((item) => item.nodeId === F).attempt, 1);
  for (let index = 0; index < 2; index += 1) assert.deepEqual((await service.next(runId)).nodes.map((node) => [node.id, node.attempt]), [[F, 2]]);
  await service.block(runId, { nodeId: F, reason: "Pause for review." });
  await service.continueRun(runId, cont);
  assert.deepEqual((await service.next(runId)).nodes.map((node) => [node.id, node.attempt]), [[F, 2]]);
}));

test("a writeRun failure after the fix checkpoint converges through flow_next and a repeated checkpoint", async () => {
  let fail = false;
  const { directory, store, service } = await setup({ store: (real) => new Proxy(real, { get: (target, key) => key === "writeRun" ? async (run) => { if (fail) throw new Error("disk failure"); return target.writeRun(run); } : target[key]?.bind?.(target) ?? target[key] }) });
  try {
    await verifyFails(service);
    await service.continueRun(runId, cont);
    fail = true;
    await assert.rejects(service.checkpoint(runId, fixRc(1)), /disk failure/);
    fail = false;
    assert.equal((await store.listReceipts(runId)).find((item) => item.nodeId === F).status, "completed");
    const ack = await service.checkpoint(runId, fixRc(1));
    assert.equal(ack.nodeId, F);
    const run = await store.readRun(runId);
    assert.equal(run.fixCycle, undefined);
    assert.deepEqual([run.retry.nodeId, run.retry.attempt], [V, 2]);
    assert.deepEqual(await attempts(store), [`${V}:1`]);
    assert.deepEqual((await service.next(runId)).nodes.map((node) => [node.id, node.attempt]), [[V, 2]]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a writeRun failure after the fix checkpoint also heals on flow_next", async () => {
  let fail = false;
  const { directory, store, service } = await setup({ store: (real) => new Proxy(real, { get: (target, key) => key === "writeRun" ? async (run) => { if (fail) throw new Error("disk failure"); return target.writeRun(run); } : target[key]?.bind?.(target) ?? target[key] }) });
  try {
    await verifyFails(service);
    await service.continueRun(runId, cont);
    fail = true;
    await assert.rejects(service.checkpoint(runId, fixRc(1)), /disk failure/);
    fail = false;
    assert.deepEqual((await service.next(runId)).nodes.map((node) => [node.id, node.attempt, node.model]), [[V, 2, "m/cheap"]]);
    assert.equal((await store.readRun(runId)).fixCycle, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a flow without fixNode keeps reopening the verify directly on continue", async () => {
  const flow = { id: "plain-fix", stopWhen: fixFlow().stopWhen, nodes: [{ id: "build" }, { id: V, after: ["build"], model: "m/strong", retryModel: "m/cheap" }, { id: "closeout", after: [V] }] };
  const { directory, service } = await setup({ flow });
  try {
    await verifyFails(service);
    const continued = await service.continueRun(runId, cont);
    assert.deepEqual(continued.next.map((node) => [node.id, node.attempt, node.model]), [[V, 2, "m/cheap"]]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("flow_review lists the fix node with its own receipts and tokens", withTemp(async ({ service, store }) => {
  await verifyFails(service);
  await service.continueRun(runId, cont);
  await service.checkpoint(runId, { ...fixRc(1), tokenUsage: { inputTokens: 10, outputTokens: 5 } });
  await service.next(runId);
  await service.checkpoint(runId, verifyRc(2, "m/cheap", { status: "pass" }));
  await service.checkpoint(runId, rc("closeout", "completed"));
  await service.next(runId);
  const report = await new RunReviewService({ stateStore: store }).review({ flowId: "fix-flow" });
  const fix = report.versions[0].nodeMetrics.find((item) => item.nodeId === F);
  assert.deepEqual({ receipts: fix.receipts, completed: fix.completed, input: fix.tokenUsage.inputTokens }, { receipts: 1, completed: 1, input: 10 });
}));

test("a run that never opened the fix node reviews as complete", withTemp(async ({ service, store }) => {
  await service.checkpoint(runId, verifyRc(1, "m/strong", { status: "pass" }));
  await service.checkpoint(runId, rc("closeout", "completed"));
  await service.next(runId);
  const report = await new RunReviewService({ stateStore: store }).review({ flowId: "fix-flow" });
  assert.equal(report.versions[0].runEvidence[0].completeness, "complete");
  assert.deepEqual(report.findings.filter((item) => item.code === "NODE_RECEIPT_MISSING"), []);
}));

// ---- Review follow-ups ----
test("fixNode requires the fix dependencies to be the verify or its ancestors", () => {
  invalid(doc([{ id: "build" }, { id: "side" }, { id: "independent_verify", after: ["build"], fixNode: "fix_findings" }, { id: "fix_findings", after: ["independent_verify", "side"] }]), "unrelated dependency");
  invalid(doc([{ id: "build" }, { id: "independent_verify", after: ["build"], fixNode: "fix_findings" }, { id: "closeout", after: ["independent_verify"] }, { id: "fix_findings", after: ["closeout"] }]), "downstream dependency");
  assert.doesNotThrow(() => validateFlowDocument(doc([{ id: "build" }, { id: "independent_verify", after: ["build"], fixNode: "fix_findings" }, { id: "fix_findings", after: ["independent_verify", "build"] }])));
  assert.throws(() => validateFlowDocument(doc(edit("fix_findings", { after: ["closeout"] }))), /downstream|unrelated/);
});

test("the archived fix of cycle 1 keeps the decision of its own cycle", withTemp(async ({ service, store }) => {
  await verifyFails(service);
  await service.continueRun(runId, { ...cont, reason: "First review." });
  await service.checkpoint(runId, fixRc(1));
  await service.next(runId);
  await verifyFails(service, 2, "m/cheap");
  await service.continueRun(runId, { ...cont, reason: "Second review." });
  await service.checkpoint(runId, fixRc(2));
  const archived = await store.listArchivedReceipts(runId);
  assert.equal(archived.find((item) => item.nodeId === F && item.attempt === 1).retryDecision.reason, "First review.");
  assert.equal(archived.find((item) => item.nodeId === V && item.attempt === 2).retryDecision.reason, "Second review.");
  const history = (await service.audit(runId)).retryHistory;
  assert.equal(history.find((item) => item.nodeId === F && item.attempt === 1).reason, "First review.");
}));

test("the fix retry budget restarts every cycle while attempt numbers stay monotonic", async () => {
  const flow = fixFlow({ retry: 6 });
  const { directory, service, store } = await setup({ flow });
  try {
    for (const cycle of [1, 2, 3]) {
      await verifyFails(service, cycle, cycle === 1 ? "m/strong" : "m/cheap");
      await service.continueRun(runId, cont);
      await service.checkpoint(runId, fixRc(cycle));
      await service.next(runId);
    }
    await verifyFails(service, 4, "m/cheap");
    const opened = await service.continueRun(runId, cont);
    assert.deepEqual(opened.next.map((node) => [node.id, node.attempt]), [[F, 4]]);
    await service.checkpoint(runId, fixRc(4, undefined, "failed"));
    const retried = await service.continueRun(runId, cont);
    assert.deepEqual(retried.next.map((node) => [node.id, node.attempt]), [[F, 5]]);
    await service.checkpoint(runId, fixRc(5, undefined, "failed", "m/fixer-retry"));
    await assert.rejects(service.continueRun(runId, cont), { code: "RETRY_LIMIT_REACHED" });
    const approved = await service.continueRun(runId, { ...cont, userApproval: "One more fix try." });
    assert.deepEqual(approved.next.map((node) => [node.id, node.attempt]), [[F, 6]]);
    assert.deepEqual(await attempts(store), [`${F}:1`, `${F}:2`, `${F}:3`, `${F}:4`, `${F}:5`, `${V}:1`, `${V}:2`, `${V}:3`]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("fix attempt numbers continue after a retried fix: failed 1, ok 2, next cycle is 3 with intact archives", withTemp(async ({ service, store }) => {
  await verifyFails(service);
  await service.continueRun(runId, cont);
  await service.checkpoint(runId, fixRc(1, undefined, "failed"));
  await service.continueRun(runId, cont);
  await service.checkpoint(runId, fixRc(2, { status: "fixed" }, "completed", "m/fixer-retry"));
  assert.deepEqual((await service.next(runId)).nodes.map((node) => [node.id, node.attempt]), [[V, 2]]);
  await verifyFails(service, 2, "m/cheap");
  const second = await service.continueRun(runId, { ...cont, reason: "Second cycle." });
  assert.deepEqual(second.next.map((node) => [node.id, node.attempt]), [[F, 3]]);
  await service.checkpoint(runId, fixRc(3));
  assert.deepEqual(await attempts(store), [`${F}:1`, `${F}:2`, `${V}:1`, `${V}:2`]);
  assert.deepEqual((await service.next(runId)).nodes.map((node) => [node.id, node.attempt]), [[V, 3]]);
}));

test("flow_block works during verify attempt 2 although the old FAIL receipt is still live", withTemp(async ({ service }) => {
  await verifyFails(service);
  await service.continueRun(runId, cont);
  await service.checkpoint(runId, fixRc(1));
  assert.deepEqual((await service.next(runId)).nodes.map((node) => [node.id, node.attempt]), [[V, 2]]);
  await service.block(runId, { nodeId: V, reason: "Provider rate limit.", reasonCode: "RATE_LIMIT" });
  const continued = await service.continueRun(runId, cont);
  assert.deepEqual(continued.next.map((node) => [node.id, node.attempt]), [[V, 2]]);
  await service.checkpoint(runId, verifyRc(2, "m/cheap", { status: "pass" }));
}));

test("audit of a passing run that never opened the fix node, with real stored receipts", withTemp(async ({ service }) => {
  await service.checkpoint(runId, verifyRc(1, "m/strong", { status: "pass" }));
  await service.checkpoint(runId, rc("closeout", "completed"));
  assert.equal((await service.next(runId)).status, "done");
  const audit = await service.audit(runId);
  assert.equal(audit.result, "passed");
  assert.deepEqual(audit.findings, []);
}));

for (const kind of ["runtime", "profile"]) for (const cycles of [1, 2]) {
  test(`switch ${kind} with a pending fix (cycle ${cycles}${cycles === 2 ? ", stale fix receipt" : ""}) keeps the cycle in sync and converges`, async () => {
    const flow = fixFlow();
    const profile = (id) => ({ flowDefinition: flow, runtime: id, executionProfileId: id, executionProfileSnapshot: { id },
      availableExecutionProfiles: [{ id: "claude", name: "Claude", runtime: "claude" }, { id: "codex", name: "Codex", runtime: "codex" }] });
    const resolver = async ({ executionProfileId } = {}) => kind === "runtime"
      ? { flowDefinition: flow, fallbackExecutions: { [F]: { runtime: "codex", model: "m/fixer-codex", retryModel: "m/fixer-codex-retry", effort: "medium" } } }
      : profile(executionProfileId ?? "claude");
    const directory = await mkdtemp(join(tmpdir(), "fix-switch-"));
    const store = new FileStateStore(directory);
    const service = new RunService({ stateStore: store, flowResolver: resolver, createId: () => runId, now: () => now });
    const r = (nodeId, status, attempt, model, output, runtime = "claude") => ({ ...rc(nodeId, status, attempt, model, output), runtime, effort: "medium" });
    try {
      await service.create({ flowId: flow.id, profileId: "work", workspace: ws, runtime: "claude", ...(kind === "profile" ? { executionProfileId: "claude" } : {}), executionMode: "guided" });
      await service.next(runId);
      await service.checkpoint(runId, r("build", "completed"));
      await service.next(runId);
      await service.checkpoint(runId, r(V, "completed", 1, "m/strong", { status: "fail" }));
      assert.equal((await service.next(runId)).reason, "STOP_RULE");
      await service.continueRun(runId, cont);
      if (cycles === 2) {
        await service.checkpoint(runId, r(F, "completed", 1, "m/fixer", { status: "fixed" }));
        await service.next(runId);
        await service.checkpoint(runId, r(V, "completed", 2, "m/cheap", { status: "fail" }));
        assert.equal((await service.next(runId)).reason, "STOP_RULE");
        await service.continueRun(runId, cont);
      }
      const pendingAttempt = cycles;
      await service.block(runId, { nodeId: F, reason: "Provider rate limit.", reasonCode: "RATE_LIMIT" });
      const review = { nodeId: F, reason: "Switch provider.", workspace: ws, worktreeReview: "Checked the worktree.", reviewedPredecessors: true, ...(kind === "profile" ? { executionProfileId: "codex" } : {}) };
      const switched = await service.switchNode(runId, review);
      assert.deepEqual(switched.next.map((node) => [node.id, node.attempt]), [[F, pendingAttempt + 1]]);
      const stored = await store.readRun(runId);
      assert.equal(stored.fixCycle.fixAttempt, pendingAttempt + 1);
      assert.equal(stored.fixAttempts[F], pendingAttempt + 1);
      assert.deepEqual((await service.next(runId)).nodes.map((node) => [node.id, node.attempt]), [[F, pendingAttempt + 1]]);
      const model = kind === "runtime" ? "m/fixer-codex" : "m/fixer";
      await service.checkpoint(runId, r(F, "completed", pendingAttempt + 1, model, { status: "fixed" }, "codex"));
      const after = await store.readRun(runId);
      assert.equal(after.fixCycle, undefined);
      assert.deepEqual([after.retry.nodeId, after.retry.attempt], [V, cycles + 1]);
      assert.deepEqual((await service.next(runId)).nodes.map((node) => [node.id, node.attempt]), [[V, cycles + 1]]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
}

test("flows without fixNode keep done strict about stray receipts", async () => {
  const { planFlowNext } = await import("../src/service/flow-scheduler.js");
  const plain = { id: "plain", nodes: [{ id: "a" }, { id: "b", after: ["a"] }] };
  const receipt = (nodeId) => ({ schemaVersion: "v1", runId, nodeId, status: "completed", recordedAt: now });
  assert.equal(planFlowNext(plain, {}, [receipt("a"), receipt("b")]).status, "done");
  assert.equal(planFlowNext(plain, {}, [receipt("a"), receipt("b"), receipt("ghost")]).status, "blocked");
});

const internalKeys = ["lastFix", "fixCycle", "fixAttempts"];
const assertNoInternalState = (value, label) => {
  const text = JSON.stringify(value);
  for (const key of internalKeys) assert.equal(text.includes(`"${key}"`), false, `${label} leaks ${key}`);
};

test("internal fix-cycle state never appears in public responses, open or closed", withTemp(async ({ service, store }) => {
  await verifyFails(service);
  assertNoInternalState(await service.get(runId), "get before cycle");
  const opened = await service.continueRun(runId, cont);
  assertNoInternalState(opened, "continue (open cycle)");
  const stored = await store.readRun(runId);
  assert.ok(stored.fixCycle && stored.fixAttempts, "the open cycle is persisted internally");
  assertNoInternalState(await service.get(runId), "get (open cycle)");
  assertNoInternalState(await service.list({ flowId: "fix-flow" }), "list (open cycle)");
  assertNoInternalState(await service.next(runId), "next (open cycle)");
  const blocked = await service.block(runId, { nodeId: F, reason: "Provider rate limit.", reasonCode: "RATE_LIMIT" });
  assertNoInternalState(blocked, "block (open cycle)");
  assertNoInternalState(await service.continueRun(runId, cont), "continue after block");
  assertNoInternalState(await service.checkpoint(runId, fixRc(1)), "checkpoint closing the cycle");
  const closed = await store.readRun(runId);
  assert.ok(closed.lastFix && closed.fixAttempts && !closed.fixCycle, "the closed cycle keeps lastFix internally");
  assertNoInternalState(await service.get(runId), "get (closed cycle)");
  assertNoInternalState(await service.list({ flowId: "fix-flow" }), "list (closed cycle)");
  assertNoInternalState(await service.next(runId), "next (closed cycle)");
  assertNoInternalState(await service.audit(runId), "audit (closed cycle)");
}));

test("in a flow with fixNode, done stays closed with a missing node even if an orphan receipt exists", async () => {
  const { planFlowNext } = await import("../src/service/flow-scheduler.js");
  const receipt = (nodeId) => ({ schemaVersion: "v1", runId, nodeId, status: "completed", recordedAt: now, output: { status: "pass" } });
  const plan = planFlowNext(fixFlow(), {}, [receipt("build"), receipt(V), receipt("ghost")]);
  assert.equal(plan.status, "ready");
  assert.deepEqual(plan.nodes.map((node) => node.id), ["closeout"]);
  const stray = planFlowNext(fixFlow(), {}, [receipt("build"), receipt(V), receipt("closeout"), receipt("ghost")]);
  assert.notEqual(stray.status, "done");
});
