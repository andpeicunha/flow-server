import { createHash, randomUUID } from "node:crypto";
import { FlowError } from "../core/errors.js";
import { transitionRun } from "../core/lifecycle.js";
import { isRfc3339DateTime } from "../core/date-time.js";
import { fingerprintWorkspace } from "../core/workspace-context.js";
import { validateOutput } from "../core/output-schema.js";
import { hashSkillFile, locateSkill, resolveFlowSkills, skillMissingError } from "../core/skill-resolver.js";
import { fixNodeIds, planFlowNext, wasBlockedForRetry } from "./flow-scheduler.js";
import { ScriptRunner } from "./script-runner.js";

// Compact acknowledgement for flow_checkpoint and flow_continue (flow_switch_runtime keeps its full response). Full state stays in flow_inspect/flow_audit.
const ackRun = (run, { nodeId, attempt, next } = {}) => ({
  runId: run.id, status: run.status,
  ...(nodeId ? { nodeId } : {}),
  ...(attempt !== undefined ? { attempt } : {}),
  ...(next !== undefined ? { next } : {}),
  ...(run.stop ? { stop: run.stop } : {}),
  ...(run.block ? { block: { reason: run.block.reason, ...(run.block.nodeId ? { nodeId: run.block.nodeId } : {}), ...(run.block.details ? { details: run.block.details } : {}) } } : {})
});
const ackNext = (run, nodeId, next) => ackRun(run, { nodeId, attempt: next.find((item) => item.id === nodeId)?.attempt, next });
const scriptBlock = (receipt, recordedAt) => receipt.status === "completed"
  ? { reason: "STOP_RULE", nodeId: receipt.nodeId, status: "script_failed", next: "Fix the cause, then call flow_continue to retry the script node.", recordedAt }
  : { reason: "NODE_FAILED", nodeId: receipt.nodeId, details: receipt.summary.slice(0, 2000), recordedAt };

const publicRun = ({ workspace, flowDefinition, fallbackExecutions, executionProfileSnapshot, retry, scriptPolicy, fixCycle, fixAttempts, lastFix, ...run }) => run;

function predecessorsOf(flow, nodeId) {
  const byId = new Map(flow.nodes.map((node) => [node.id, node]));
  const found = new Set();
  const visit = (id) => {
    const node = byId.get(id);
    for (const parent of [...(node?.after ?? node?.dependsOn ?? []), ...(node?.when?.step ? [node.when.step] : [])]) {
      if (found.has(parent)) continue;
      found.add(parent);
      visit(parent);
    }
  };
  visit(nodeId);
  return [...found].sort();
}

const APPROVAL_MAX = 2000;
const DEFAULT_RETRIES = 3;

// The pending retry attempt swaps the node model for its retryModel (fallback runtime uses its own mapped retryModel).
function retryModelFor(node, run) {
  const selected = run.nodeExecutions?.[node?.id];
  if (selected && selected.runtime !== run.runtime) return selected.retryModel;
  return node?.retryModel;
}

export class RunService {
  constructor({ stateStore, flowResolver, now = () => new Date().toISOString(), createId = () => `run_${randomUUID()}`, getWorkspaceFingerprint = fingerprintWorkspace, scriptRunner = new ScriptRunner() } = {}) {
    this.stateStore = stateStore;
    this.now = now;
    this.createId = createId;
    this.flowResolver = flowResolver;
    this.getWorkspaceFingerprint = getWorkspaceFingerprint;
    this.runLocks = new Map();
    this.scriptRunner = scriptRunner;
    this.scriptsInFlight = new Set();
  }

  async lockRun(id, operation) {
    const previous = this.runLocks.get(id) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    this.runLocks.set(id, current);
    await previous;
    try { return await operation(); }
    finally {
      release();
      if (this.runLocks.get(id) === current) this.runLocks.delete(id);
    }
  }

  async list({ flowId, profileId, runId } = {}) {
    const runs = await this.stateStore.listRuns();
    return runs.filter((run) => (!flowId || run.flowId === flowId) && (!profileId || run.profileId === profileId) && (!runId || run.id === runId)).map(publicRun);
  }

  async get(id) {
    try {
      return publicRun(await this.stateStore.readRun(id));
    } catch (error) {
      if (error.code === "ENOENT") throw new FlowError("RUN_NOT_FOUND", "The requested run does not exist.");
      throw error;
    }
  }

  async retryContext(id, nodeId) {
    const run = await this.stateStore.readRun(id).catch((error) => {
      if (error.code === "ENOENT") throw new FlowError("RUN_NOT_FOUND", "The requested run does not exist.");
      throw error;
    });
    const node = run.flowDefinition?.nodes?.find((item) => item.id === nodeId);
    if (!node) throw new FlowError("NODE_NOT_FOUND", "The node is not in the pinned flow definition.");
    const receipts = await this.stateStore.listReceipts(id);
    const predecessors = predecessorsOf(run.flowDefinition, nodeId);
    const currentSourceExecutionProfiles = !run.executionProfileSnapshot && !run.executionProfileId && this.flowResolver && run.flowSourceId && run.flowContentHash && run.block?.reason === "RATE_LIMIT"
      ? await this.currentSourceProfiles(run) : undefined;
    return {
      ...(currentSourceExecutionProfiles ? { currentSourceExecutionProfiles } : {}),
      runId: id, nodeId, runStatus: run.status, workspace: run.workspace,
      ...(run.executionProfileId ? { executionProfileId: run.executionProfileId } : {}),
      ...(run.availableExecutionProfiles ? { availableExecutionProfiles: run.availableExecutionProfiles } : {}),
      ...(run.nodeExecutions?.[nodeId] ? { selectedExecution: run.nodeExecutions[nodeId] } : {}),
      ...(run.fallbackExecutions?.[nodeId] ? { fallbackExecution: run.fallbackExecutions[nodeId] } : {}),
      failedReceipt: receipts.find((item) => item.nodeId === nodeId),
      predecessors: predecessors.map((parent) => ({ nodeId: parent, receipt: receipts.find((item) => item.nodeId === parent) ?? null })),
      otherFailures: receipts.filter((item) => item.status === "failed" && item.nodeId !== nodeId).map((item) => item.nodeId),
      retryPending: run.retry?.nodeId === nodeId,
      history: (await this.stateStore.listArchivedReceipts(id)).filter((item) => item.nodeId === nodeId)
    };
  }

  async currentSourceProfiles(run) {
    const result = await this.flowResolver({ flowId: run.flowId, profileId: run.profileId, workspace: run.workspace,
      flowSourceId: run.flowSourceId, flowContentHash: run.flowContentHash, discoverExecutionProfiles: true });
    return result.candidates ?? [];
  }

  // While a fix cycle is open, the live receipt of the fix node from an earlier cycle (or earlier attempt) is stale evidence, not the current attempt.
  // Likewise the live receipt of a node with a pending retry attempt (the previous attempt stays on disk until the new one overwrites it).
  effectiveReceipts(run, stored) {
    const cycle = run.fixCycle;
    const retry = run.retry;
    return stored.filter((item) => (!cycle || item.nodeId !== cycle.fixNodeId || (item.attempt ?? 1) === cycle.fixAttempt)
      && (!retry || item.nodeId !== retry.nodeId || (item.attempt ?? 1) === retry.attempt));
  }

  // Retry budget position of an attempt: the fix node's budget restarts with every cycle while attempt numbers stay monotonic.
  budgetAttempt(run, nodeId, attempt) {
    return run.fixCycle?.fixNodeId === nodeId ? attempt - run.fixCycle.firstFixAttempt + 1 : attempt;
  }

  // A re-dispatch of the pending fix (retry or runtime/profile switch) moves the cycle and the monotonic counter together.
  bumpFixAttempt(run, nodeId, attempt) {
    if (run.fixCycle?.fixNodeId !== nodeId) return;
    run.fixCycle = { ...run.fixCycle, fixAttempt: attempt };
    run.fixAttempts = { ...run.fixAttempts, [nodeId]: attempt };
  }

  // Archives the fix receipt of an earlier cycle before a new fix receipt overwrites the single live file. Skips attempts already archived (e.g. by retryNode).
  async archivePreviousFix(run) {
    const cycle = run.fixCycle;
    const live = (await this.stateStore.listReceipts(run.id)).find((item) => item.nodeId === cycle.fixNodeId);
    if (!live || (live.attempt ?? 1) === cycle.fixAttempt || !["failed", "completed"].includes(live.status)) return;
    const archived = await this.stateStore.listArchivedReceipts(run.id);
    if (archived.some((item) => item.nodeId === live.nodeId && (item.attempt ?? 1) === (live.attempt ?? 1))) return;
    const { reason, reviewedNodeIds, requestedAt } = run.lastFix?.nodeId === live.nodeId && run.lastFix.attempt === (live.attempt ?? 1) ? run.lastFix.decision : cycle.decision;
    await this.stateStore.archiveFailedReceipt(live, { reason, reviewedNodeIds, requestedAt });
  }

  // Closes a cycle whose fix is recorded as fixed: archives the failed verify receipt and opens the next verify attempt through the retry path.
  // Mutates run only; the caller persists it with one writeRun. Idempotent so a crash before that write converges on re-execution.
  async closeFixCycle(run) {
    const cycle = run.fixCycle;
    const verify = (await this.stateStore.listReceipts(run.id)).find((item) => item.nodeId === cycle.verifyNodeId);
    const decision = verify && (verify.attempt ?? 1) === cycle.verifyAttempt ? await this.stateStore.archiveFailedReceipt(verify, cycle.decision) : cycle.decision;
    const { reason, reviewedNodeIds, requestedAt } = cycle.decision;
    run.lastFix = { nodeId: cycle.fixNodeId, attempt: cycle.fixAttempt, decision: { reason, reviewedNodeIds, requestedAt } };
    delete run.fixCycle;
    run.retry = { nodeId: cycle.verifyNodeId, attempt: cycle.verifyAttempt + 1, ...decision };
  }

  // A crash after the fix receipt was written but before run.json was updated leaves the cycle open with a fixed receipt: finish it.
  async healFixCycle(run) {
    const cycle = run.fixCycle;
    if (!cycle) return undefined;
    const live = (await this.stateStore.listReceipts(run.id)).find((item) => item.nodeId === cycle.fixNodeId);
    if (!live || (live.attempt ?? 1) !== cycle.fixAttempt || live.status !== "completed") return undefined;
    delete run.retry;
    await this.closeFixCycle(run);
    await this.stateStore.writeRun(run);
    return { fixNodeId: cycle.fixNodeId, attempt: cycle.fixAttempt };
  }

  // Returns { userApproval, approvedAt } only when the limit is exceeded and a valid approval was given; throws on limit without approval.
  retryLimitDecision(node, attempt, userApproval) {
    if (attempt <= (node.retry ?? DEFAULT_RETRIES)) return {};
    if (userApproval === undefined || userApproval === null) throw new FlowError("RETRY_LIMIT_REACHED", "This node has reached its configured retry limit. Ask the user for explicit approval and pass it as userApproval to allow one more attempt.");
    if (typeof userApproval !== "string" || !userApproval.trim() || userApproval.length > APPROVAL_MAX) {
      throw new FlowError("INVALID_RETRY_APPROVAL", "userApproval must be the user's own non-empty approval text, up to 2000 characters.");
    }
    return { userApproval: userApproval.trim(), approvedAt: this.now() };
  }

  retryNode(id, review) { return this.lockRun(id, () => this.retryNodeUnlocked(id, review ?? {})); }

  async retryNodeUnlocked(id, { nodeId, failedRecordedAt, workspace, reviewedNodeIds, worktreeReview, reason, userApproval } = {}) {
    const run = await this.stateStore.readRun(id);
    if (run.status !== "running" && !(run.status === "blocked" && ["DEPENDENCY_FAILED", "NODE_FAILED"].includes(run.block?.reason))) throw new FlowError("RETRY_RUN_NOT_RUNNING", "Only a running run or one blocked by a failed node can retry. Resume a paused run first; terminal runs cannot retry.");
    if (run.retry) throw new FlowError("RETRY_ALREADY_PENDING", "Complete the pending node retry before requesting another.");
    const node = run.flowDefinition?.nodes?.find((item) => item.id === nodeId);
    if (!node) throw new FlowError("NODE_NOT_FOUND", "The node is not in the pinned flow definition.");
    const receipts = await this.stateStore.listReceipts(id);
    const failed = receipts.find((item) => item.nodeId === nodeId);
    if (failed?.status !== "failed") throw new FlowError("RETRY_NODE_NOT_FAILED", "Only a node with a failed receipt can be retried.");
    if (failedRecordedAt !== failed.recordedAt) throw new FlowError("RETRY_RECEIPT_CHANGED", "The failed receipt changed. Inspect it again before retrying.");
    if (workspace !== run.workspace || typeof workspace !== "string") throw new FlowError("RETRY_WORKSPACE_MISMATCH", "The retry must use the run's pinned workspace.");
    const predecessors = predecessorsOf(run.flowDefinition, nodeId);
    const expected = new Set(predecessors);
    const reviewed = Array.isArray(reviewedNodeIds) && reviewedNodeIds.every((item) => typeof item === "string") ? new Set(reviewedNodeIds) : undefined;
    if (!reviewed || reviewed.size !== reviewedNodeIds.length || reviewed.size !== expected.size || [...expected].some((item) => !reviewed.has(item))) {
      throw new FlowError("RETRY_REVIEW_INCOMPLETE", "Review every predecessor receipt before retrying the failed node.");
    }
    if (predecessors.some((parent) => !["completed", "skipped"].includes(receipts.find((item) => item.nodeId === parent)?.status)) ||
      receipts.some((item) => item.status === "failed" && item.nodeId !== nodeId)) {
      throw new FlowError("RETRY_PREDECESSOR_UNSAFE", "A predecessor or another node is failed or missing. Resolve the inconsistency before retrying.");
    }
    if (typeof worktreeReview !== "string" || !worktreeReview.trim() || worktreeReview.length > 2000 ||
      typeof reason !== "string" || !reason.trim() || reason.length > 2000) {
      throw new FlowError("RETRY_REVIEW_INCOMPLETE", "Describe the current worktree evidence and why this node needs a retry.");
    }
    const attempt = failed.attempt ?? 1;
    const approval = this.retryLimitDecision(node, this.budgetAttempt(run, nodeId, attempt), userApproval);
    const retryDecision = { reason, worktreeReview, reviewedNodeIds: predecessors, requestedAt: this.now(), ...approval };
    const archivedDecision = await this.stateStore.archiveFailedReceipt(failed, retryDecision);
    run.retry = { nodeId, attempt: attempt + 1, ...archivedDecision };
    this.bumpFixAttempt(run, nodeId, attempt + 1);
    if (run.status === "blocked") {
      run.blockHistory = [...(run.blockHistory ?? []), { ...run.block, resolution: reason, resolvedAt: this.now(), ...approval }];
      delete run.block;
      run.status = transitionRun(run.status, "continue");
    }
    await this.stateStore.writeRun(run);
    return { runId: id, nodeId, attempt: run.retry.attempt, status: "ready_for_retry" };
  }

  async create({ flowId, profileId, workspace, runtime, executionProfileId, executionMode, task, flowSourceId, flowContentHash, flowGitCommit, reuseFromRunId, reuseNodeIds }) {
    if (executionProfileId && !this.flowResolver) throw new FlowError("EXECUTION_PROFILE_UNAVAILABLE", "This service cannot resolve execution profiles.");
    const resolved = this.flowResolver ? await this.flowResolver({ flowId, profileId, workspace, runtime, executionProfileId }) : {};
    const selectedRuntime = resolved.runtime ?? runtime;
    if (!["codex", "claude"].includes(selectedRuntime)) throw new FlowError("INVALID_RUN_REQUEST", "A configured or requested runtime is required.");
    let workspaceFingerprint;
    try { workspaceFingerprint = await this.getWorkspaceFingerprint(workspace); }
    catch { workspaceFingerprint = undefined; }
    if (reuseFromRunId && !workspaceFingerprint) throw new FlowError("REUSE_CONTEXT_UNAVAILABLE", "The destination workspace revision and OpenSpec context could not be verified.");
    const flowDefinition = resolved.flowDefinition;
    if (flowDefinition?.nodes?.some((node) => node.script) && !resolved.scriptPolicy) throw new FlowError("FLOW_SCRIPT_POLICY_REQUIRED", "This flow has script nodes but its source has no policy.scripts.");
    // Fail early and predictably: every Skill declared by every node (even nodes a condition may skip) must resolve before a run exists.
    let skillResolution;
    if (flowDefinition && Array.isArray(resolved.skillRoots)) {
      const { skills, missing } = await resolveFlowSkills(flowDefinition, resolved.skillRoots);
      if (missing.length) throw skillMissingError(missing, resolved.skillRoots);
      if (Object.keys(skills).length) skillResolution = { roots: resolved.skillRoots, configured: resolved.skillRootsConfigured === true, skills };
    }
    const taskHash = createHash("sha256").update(task ?? "").digest("hex");
    const flowIdentityHash = createHash("sha256").update(JSON.stringify(flowDefinition ?? {})).digest("hex");
    const reuseContextHash = workspaceFingerprint ? createHash("sha256")
      .update([workspaceFingerprint.contextHash, workspaceFingerprint.openSpecHash, taskHash, flowIdentityHash,
        resolved.flowContentHash ?? flowContentHash ?? "", resolved.profileId ?? profileId ?? "",
        resolved.executionProfileId ?? executionProfileId ?? "", resolved.flowGitCommit ?? flowGitCommit ?? "", selectedRuntime].join("\0")).digest("hex") : undefined;
    const run = {
      schemaVersion: "v1",
      id: this.createId(),
      flowId,
      ...(resolved.profileId || profileId ? { profileId: resolved.profileId ?? profileId } : {}),
      ...(resolved.flowSourceId || flowSourceId ? { flowSourceId: resolved.flowSourceId ?? flowSourceId } : {}),
      ...(resolved.flowContentHash || flowContentHash ? { flowContentHash: resolved.flowContentHash ?? flowContentHash } : {}),
      ...(resolved.flowGitCommit || flowGitCommit ? { flowGitCommit: resolved.flowGitCommit ?? flowGitCommit } : {}),
      ...(resolved.flowDefinition ? { flowDefinition: resolved.flowDefinition } : {}),
      ...(resolved.scriptPolicy ? { scriptPolicy: resolved.scriptPolicy } : {}),
      ...(skillResolution ? { skillResolution } : {}),
      ...(resolved.executionProfileId ? { executionProfileId: resolved.executionProfileId, executionProfileSnapshot: resolved.executionProfileSnapshot,
        availableExecutionProfiles: resolved.availableExecutionProfiles, nodeExecutions: {} } : {}),
      ...(resolved.fallbackExecutions ? { fallbackExecutions: resolved.fallbackExecutions, nodeExecutions: {} } : {}),
      ...(task !== undefined ? { task } : {}),
      ...(workspaceFingerprint ? { workspaceHead: workspaceFingerprint.head, workspaceContextHash: workspaceFingerprint.contextHash,
        openSpecHash: workspaceFingerprint.openSpecHash, taskHash, reuseContextHash } : {}),
      ...(reuseFromRunId ? { reuseFromRunId } : {}),
      workspace,
      runtime: selectedRuntime,
      executionMode,
      status: "created",
      createdAt: this.now()
    };
    await this.stateStore.writeRun(run);
    if (reuseFromRunId) {
      try {
        run.reusedNodeIds = await this.reuseReceipts(run, reuseFromRunId, reuseNodeIds);
        await this.stateStore.writeRun(run);
      } catch (error) {
        await this.stateStore.removeRun(run.id).catch(() => {});
        throw error;
      }
    }
    return publicRun(run);
  }

  async reuseReceipts(run, sourceRunId, nodeIds) {
    if (sourceRunId === run.id) throw new FlowError("REUSE_SOURCE_INVALID", "A run cannot reuse receipts from itself.");
    if (!Array.isArray(nodeIds) || nodeIds.length < 1 || nodeIds.length > 128 || new Set(nodeIds).size !== nodeIds.length || nodeIds.some((nodeId) => typeof nodeId !== "string" || !/^[a-z][a-z0-9_-]{0,62}$/.test(nodeId))) {
      throw new FlowError("REUSE_NODES_INVALID", "Select unique node IDs to reuse.");
    }
    let source;
    try { source = await this.stateStore.readRun(sourceRunId); }
    catch (error) { if (error.code === "ENOENT") throw new FlowError("REUSE_SOURCE_NOT_FOUND", "The source run does not exist."); throw error; }
    const sameContext = ["completed", "stopped"].includes(source.status)
      && source.flowId === run.flowId && source.profileId === run.profileId
      && source.executionProfileId === run.executionProfileId
      && source.runtime === run.runtime
      && source.flowContentHash === run.flowContentHash && source.flowGitCommit === run.flowGitCommit
      && source.taskHash && source.taskHash === run.taskHash
      && source.workspaceContextHash === run.workspaceContextHash && source.openSpecHash === run.openSpecHash
      && source.reuseContextHash === run.reuseContextHash;
    if (!sameContext) throw new FlowError("REUSE_CONTEXT_MISMATCH", "The source run does not match the current code, OpenSpec, task, flow, profile, or workspace context.");
    const sourceNodes = new Map((source.flowDefinition?.nodes ?? []).map((node) => [node.id, node]));
    const targetNodes = new Map((run.flowDefinition?.nodes ?? []).map((node) => [node.id, node]));
    const sourceReceipts = new Map((await this.stateStore.listReceipts(sourceRunId)).map((receipt) => [receipt.nodeId, receipt]));
    const selected = new Set(nodeIds);
    for (const nodeId of nodeIds) {
      const node = sourceNodes.get(nodeId);
      const receipt = sourceReceipts.get(nodeId);
      if (!node || !targetNodes.has(nodeId) || node.reusable !== true || receipt?.status !== "completed") {
        throw new FlowError("REUSE_NODE_INELIGIBLE", `Node ${nodeId} is not an explicitly reusable completed node.`);
      }
      const dependencies = predecessorsOf(source.flowDefinition, nodeId);
      if (dependencies.some((dependency) => !selected.has(dependency) || !sourceReceipts.has(dependency))) {
        throw new FlowError("REUSE_DEPENDENCIES_INCOMPLETE", `Include every completed predecessor of reusable node ${nodeId}.`);
      }
    }
    const toWrite = [];
    for (const nodeId of nodeIds) {
      const original = sourceReceipts.get(nodeId);
      const receipt = { ...original, runId: run.id, recordedAt: this.now(), attempt: 1,
        reusedFrom: { runId: sourceRunId, nodeId, contextHash: run.reuseContextHash } };
      delete receipt.serverTiming; // timing belongs to the source run, not to this reuse
      if (original.output?.reportPath && original.output.reportSha256) {
        const sourceReport = await this.stateStore.readReport(sourceRunId, original.output.reportPath);
        if (sourceReport.reportSha256 !== original.output.reportSha256) throw new FlowError("REUSE_REPORT_INVALID", `The source report for node ${nodeId} has changed.`);
        const copied = await this.stateStore.writeReport(run.id, nodeId, sourceReport.report);
        if (copied.reportSha256 !== original.output.reportSha256) throw new FlowError("REUSE_REPORT_INVALID", `The copied report for node ${nodeId} changed.`);
        receipt.output = { ...original.output, ...copied };
      }
      toWrite.push(receipt);
    }
    for (const receipt of toWrite) {
      this.validateReceiptEvidence(receipt);
      await this.stateStore.writeReceipt(receipt);
    }
    return nodeIds;
  }

  writeReport(id, nodeId, report) { return this.lockRun(id, () => this.writeReportUnlocked(id, nodeId, report)); }

  async writeReportUnlocked(id, nodeId, report) {
    const run = await this.stateStore.readRun(id).catch((error) => {
      if (error.code === "ENOENT") throw new FlowError("RUN_NOT_FOUND", "The requested run does not exist.");
      throw error;
    });
    if (!["created", "running"].includes(run.status)) throw new FlowError("RUN_NOT_ACTIVE", "Reports can only be written during an active run.");
    const node = run.flowDefinition?.nodes?.find((item) => item.id === nodeId);
    if (!node) throw new FlowError("NODE_NOT_FOUND", "The node is not in the pinned flow definition.");
    const receipts = await this.stateStore.listReceipts(id);
    if (receipts.some((receipt) => receipt.nodeId === nodeId)) throw new FlowError("REPORT_NODE_COMPLETE", "A node with a receipt cannot write or replace its report.");
    const planned = await this.planNextForRun(run);
    if (planned.result.status !== "ready" || !planned.result.nodes.some((item) => item.id === nodeId)) throw new FlowError("NODE_NOT_READY", "Only a ready node may write a report.");
    try { return await this.stateStore.writeReport(id, nodeId, report); }
    catch (error) { throw new FlowError("INVALID_REPORT", error.message || "The node report could not be stored."); }
  }

  async readReport(id, nodeId) {
    try { await this.stateStore.readRun(id); }
    catch (error) { if (error.code === "ENOENT") throw new FlowError("RUN_NOT_FOUND", "The requested run does not exist."); throw error; }
    const receipts = await this.stateStore.listReceipts(id).catch((error) => {
      if (error.code === "ENOENT") throw new FlowError("RUN_NOT_FOUND", "The requested run does not exist.");
      throw error;
    });
    const receipt = receipts.find((item) => item.nodeId === nodeId && ["completed", "failed"].includes(item.status));
    const output = receipt?.output;
    if (!output?.reportPath || !output.reportSha256) throw new FlowError("REPORT_NOT_FOUND", "This completed node has no report reference.");
    let result;
    try { result = await this.stateStore.readReport(id, output.reportPath); }
    catch { throw new FlowError("REPORT_INVALID", "The referenced report is missing or invalid."); }
    if (result.reportSha256 !== output.reportSha256) throw new FlowError("REPORT_HASH_MISMATCH", "The referenced report digest does not match its receipt.");
    return { runId: id, nodeId, reportPath: output.reportPath, reportSha256: result.reportSha256, report: result.report };
  }

  transition(id, action) { return this.lockRun(id, () => this.transitionUnlocked(id, action)); }

  block(id, details) { return this.lockRun(id, () => this.blockUnlocked(id, details)); }

  async blockUnlocked(id, { nodeId, reason, reasonCode } = {}) {
    const run = await this.stateStore.readRun(id);
    if (run.status !== "running") throw new FlowError("RUN_NOT_RUNNING", "Only a running run can be blocked.");
    if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) throw new FlowError("INVALID_BLOCK", "Give a short reason for the block.");
    if (reasonCode !== undefined && reasonCode !== "RATE_LIMIT") throw new FlowError("INVALID_BLOCK", "Unsupported block reason code.");
    if (typeof nodeId !== "string" || !run.flowDefinition?.nodes?.some((node) => node.id === nodeId)) throw new FlowError("INVALID_BLOCK", "Name the pending node in this run.");
    const receipts = this.effectiveReceipts(run, await this.stateStore.listReceipts(id));
    if (receipts.some((receipt) => receipt.nodeId === nodeId)) throw new FlowError("INVALID_BLOCK", "The pending node already has a receipt. Use the failed-node retry path if it failed.");
    const planned = planFlowNext(run.flowDefinition, run, receipts);
    if (planned.status !== "ready" || !planned.nodes.some((node) => node.id === nodeId)) throw new FlowError("BLOCK_NODE_NOT_READY", "Only a ready pending node can be blocked.");
    run.status = transitionRun(run.status, "block");
    run.block = { nodeId, reason: reasonCode ?? reason.trim(), ...(reasonCode ? { details: reason.trim() } : {}), recordedAt: this.now() };
    await this.stateStore.writeRun(run);
    return publicRun(run);
  }

  switchNode(id, review) { return this.lockRun(id, () => this.switchNodeUnlocked(id, review)); }

  async switchNodeUnlocked(id, { nodeId, executionProfileId, reason, workspace, worktreeReview, reviewedPredecessors } = {}) {
    const run = await this.stateStore.readRun(id);
    if (run.flowDefinition?.nodes?.find((item) => item.id === nodeId)?.script) throw new FlowError("SCRIPT_NODE_NO_RUNTIME", "Script nodes have no runtime to switch.");
    if (executionProfileId) return this.switchExecutionProfileUnlocked(run, { nodeId, executionProfileId, reason, workspace, worktreeReview, reviewedPredecessors });
    if (!run.fallbackExecutions?.[nodeId]) {
      const candidates = run.executionProfileSnapshot ? (run.availableExecutionProfiles ?? []).filter(({ id }) => id !== run.executionProfileId)
        : this.flowResolver ? await this.currentSourceProfiles(run) : [];
      if (candidates.length) throw new FlowError("EXECUTION_PROFILE_REQUIRED", `Choose an execution profile: ${candidates.map(({ id, runtime }) => `${id} (${runtime})`).join(", ")}.`);
      throw new FlowError("FALLBACK_NOT_CONFIGURED", "This run has no configured fallback for the node.");
    }
    if (run.status !== "blocked" || run.block?.reason !== "RATE_LIMIT" || run.block.nodeId !== nodeId) {
      throw new FlowError("FALLBACK_NOT_BLOCKED", "Switch only the node blocked by a provider rate limit.");
    }
    if (run.retry) throw new FlowError("RETRY_ALREADY_PENDING", "Complete the pending retry before switching runtimes.");
    if (workspace !== run.workspace || typeof workspace !== "string") throw new FlowError("RETRY_WORKSPACE_MISMATCH", "Use the pinned workspace for this run.");
    if (typeof reason !== "string" || !reason.trim() || reason.length > 2000 ||
      typeof worktreeReview !== "string" || !worktreeReview.trim() || worktreeReview.length > 2000 || reviewedPredecessors !== true) {
      throw new FlowError("CONTINUE_REVIEW_REQUIRED", "Review the worktree and completed predecessors before switching runtimes.");
    }
    const receipts = this.effectiveReceipts(run, await this.stateStore.listReceipts(id));
    if (receipts.some((receipt) => receipt.nodeId === nodeId)) throw new FlowError("FALLBACK_RECEIPT_EXISTS", "The node already has a receipt. Use the retry path instead.");
    const predecessors = predecessorsOf(run.flowDefinition, nodeId);
    if (predecessors.some((parent) => !["completed", "skipped"].includes(receipts.find((item) => item.nodeId === parent)?.status)) ||
      receipts.some((item) => item.status === "failed")) throw new FlowError("RETRY_PREDECESSOR_UNSAFE", "A predecessor or another node is failed or missing.");
    const planned = planFlowNext(run.flowDefinition, run, receipts);
    if (planned.status !== "ready" || !planned.nodes.some((node) => node.id === nodeId)) throw new FlowError("BLOCK_NODE_NOT_READY", "The pending node is no longer ready.");
    const current = run.nodeExecutions?.[nodeId];
    if (!current || current.runtime !== run.runtime) throw new FlowError("FALLBACK_SELECTION_CHANGED", "Inspect the selected node runtime before switching.");
    const node = run.flowDefinition.nodes.find((item) => item.id === nodeId);
    const attempt = run.fixCycle?.fixNodeId === nodeId ? run.fixCycle.fixAttempt : current.attempt ?? 1;
    if (this.budgetAttempt(run, nodeId, attempt) > (node.retry ?? DEFAULT_RETRIES)) throw new FlowError("RETRY_LIMIT_REACHED", "This node has reached its configured retry limit.");
    const selected = { ...run.fallbackExecutions[nodeId], attempt: attempt + 1, selectedAt: this.now() };
    run.nodeExecutions[nodeId] = selected;
    this.bumpFixAttempt(run, nodeId, attempt + 1);
    run.executionHistory = [...(run.executionHistory ?? []), { nodeId, from: current, to: selected,
      reason: reason.trim(), worktreeReview, reviewedNodeIds: predecessors, recordedAt: this.now() }];
    run.blockHistory = [...(run.blockHistory ?? []), { ...run.block, resolution: reason.trim(), resolvedAt: this.now() }];
    delete run.block;
    run.status = transitionRun(run.status, "continue");
    await this.stateStore.writeRun(run);
    await this.recordDispatches(run, planned.nodes.filter((item) => item.id === nodeId));
    return { ...publicRun(run), next: this.readyNodesWithAttempt(planned.nodes.filter((item) => item.id === nodeId), run) };
  }

  async switchExecutionProfileUnlocked(run, { nodeId, executionProfileId, reason, workspace, worktreeReview, reviewedPredecessors }) {
    if (run.status !== "blocked" || run.block?.reason !== "RATE_LIMIT" || run.block.nodeId !== nodeId) {
      throw new FlowError("FALLBACK_NOT_BLOCKED", "Switch the execution profile only for the pending node blocked by a provider rate limit.");
    }
    if (run.retry) throw new FlowError("RETRY_ALREADY_PENDING", "Complete the pending retry before switching execution profiles.");
    if (workspace !== run.workspace || typeof workspace !== "string") throw new FlowError("RETRY_WORKSPACE_MISMATCH", "Use the pinned workspace for this run.");
    if (typeof reason !== "string" || !reason.trim() || reason.length > 2000 ||
      typeof worktreeReview !== "string" || !worktreeReview.trim() || worktreeReview.length > 2000 || reviewedPredecessors !== true) {
      throw new FlowError("CONTINUE_REVIEW_REQUIRED", "Review the pinned worktree and completed predecessors before switching execution profiles.");
    }
    if (!this.flowResolver) throw new FlowError("EXECUTION_PROFILE_UNAVAILABLE", "This service cannot resolve execution profiles.");
    if (!run.executionProfileSnapshot) await this.currentSourceProfiles(run);
    const resolved = await this.flowResolver({ flowId: run.flowId, profileId: run.profileId, workspace: run.workspace, executionProfileId });
    if (resolved.flowContentHash && run.flowContentHash && resolved.flowContentHash !== run.flowContentHash) {
      throw new FlowError("FLOW_CONTENT_CHANGED", "The flow source changed after this run started. The execution profile was not switched.");
    }
    if (resolved.flowSourceId && run.flowSourceId && resolved.flowSourceId !== run.flowSourceId) {
      throw new FlowError("FLOW_SOURCE_MISMATCH", "The execution profile does not belong to this run's flow source.");
    }
    if (!resolved.executionProfileSnapshot || !resolved.flowDefinition?.nodes) {
      throw new FlowError("EXECUTION_PROFILE_NOT_FOUND", "The requested execution profile could not be resolved for this run.");
    }
    if (executionProfileId === run.executionProfileId) throw new FlowError("EXECUTION_PROFILE_UNCHANGED", "Choose a different execution profile to switch this run.");
    const receipts = this.effectiveReceipts(run, await this.stateStore.listReceipts(run.id));
    if (receipts.some((item) => item.status === "failed")) throw new FlowError("RETRY_PREDECESSOR_UNSAFE", "Resolve failed nodes before switching execution profiles.");
    const predecessors = predecessorsOf(run.flowDefinition, nodeId);
    if (predecessors.some((parent) => !["completed", "skipped"].includes(receipts.find((item) => item.nodeId === parent)?.status))) {
      throw new FlowError("RETRY_PREDECESSOR_UNSAFE", "Review every completed predecessor before switching execution profiles.");
    }
    if (receipts.some((item) => item.nodeId === nodeId)) throw new FlowError("FALLBACK_RECEIPT_EXISTS", "The blocked node already has a receipt.");
    const plannedBeforeSwitch = planFlowNext(run.flowDefinition, run, receipts);
    if (plannedBeforeSwitch.status !== "ready" || !plannedBeforeSwitch.nodes.some((item) => item.id === nodeId)) throw new FlowError("BLOCK_NODE_NOT_READY", "The pending node is no longer ready.");
    const node = run.flowDefinition.nodes.find((item) => item.id === nodeId);
    const oldSelection = run.nodeExecutions?.[nodeId] ?? (!run.executionProfileSnapshot && node && run.runtime
      ? { runtime: run.runtime, model: node.model, effort: node.effort ?? node.variant ?? "medium", attempt: 1 } : undefined);
    if (!node || !oldSelection) throw new FlowError("FALLBACK_SELECTION_CHANGED", "Inspect the selected node execution before switching.");
    const attempt = run.fixCycle?.fixNodeId === nodeId ? run.fixCycle.fixAttempt : oldSelection.attempt ?? 1;
    if (this.budgetAttempt(run, nodeId, attempt) > (node.retry ?? DEFAULT_RETRIES)) throw new FlowError("RETRY_LIMIT_REACHED", "This node has reached its configured retry limit.");

    const previousProfile = run.executionProfileSnapshot;
    run.flowDefinition = resolved.flowDefinition;
    run.runtime = resolved.runtime;
    run.executionProfileId = resolved.executionProfileId;
    run.executionProfileSnapshot = resolved.executionProfileSnapshot;
    run.availableExecutionProfiles = resolved.availableExecutionProfiles;
    delete run.fallbackExecutions;
    run.nodeExecutions ??= {};
    for (const pending of resolved.flowDefinition.nodes) {
      if (receipts.some((item) => item.nodeId === pending.id)) continue;
      run.nodeExecutions[pending.id] = {
        runtime: resolved.runtime,
        model: pending.model,
        effort: pending.effort ?? pending.variant ?? "medium",
        attempt: pending.id === nodeId ? attempt + 1 : 1,
        selectedAt: this.now()
      };
    }
    this.bumpFixAttempt(run, nodeId, attempt + 1);
    run.executionHistory = [...(run.executionHistory ?? []), {
      nodeId,
      from: { profile: previousProfile, profileId: previousProfile?.id ?? oldSelection.runtime, runtime: oldSelection.runtime, model: oldSelection.model },
      to: { profile: resolved.executionProfileSnapshot, profileId: executionProfileId, runtime: resolved.runtime, model: run.nodeExecutions[nodeId].model },
      reason: reason.trim(), worktreeReview, reviewedNodeIds: predecessors, recordedAt: this.now()
    }];
    run.blockHistory = [...(run.blockHistory ?? []), { ...run.block, resolution: reason.trim(), resolvedAt: this.now() }];
    delete run.block;
    run.status = transitionRun(run.status, "continue");
    await this.stateStore.writeRun(run);
    const planned = planFlowNext(run.flowDefinition, run, receipts);
    if (planned.status === "ready") await this.recordDispatches(run, planned.nodes);
    return { ...publicRun(run), next: planned.status === "ready" ? this.readyNodesWithAttempt(planned.nodes, run) : [] };
  }

  continueRun(id, resolution) { return this.lockRun(id, () => this.continueRunUnlocked(id, resolution)); }

  async continueRunUnlocked(id, { reason, workspace, worktreeReview, reviewedPredecessors, userApproval } = {}) {
    const run = await this.stateStore.readRun(id);
    if (run.status !== "blocked" || !run.block) throw new FlowError("RUN_NOT_BLOCKED", "This run has no open block.");
    if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) throw new FlowError("INVALID_RESOLUTION", "Describe what fixed the block before continuing.");
    if (run.block.reason === "RATE_LIMIT" && (run.fallbackExecutions?.[run.block.nodeId] || run.availableExecutionProfiles?.some(({ id }) => id !== run.executionProfileId))) {
      throw new FlowError("FALLBACK_SELECTION_REQUIRED", "Select another execution profile with flow_switch_runtime after reviewing the pinned worktree.");
    }
    const receipts = this.effectiveReceipts(run, await this.stateStore.listReceipts(id));
    const failures = receipts.filter((receipt) => receipt.status === "failed");
    if (run.block.reason === "STOP_RULE") {
      const nodeId = run.block.nodeId;
      const current = receipts.find((receipt) => receipt.nodeId === nodeId);
      const plannedBlock = planFlowNext(run.flowDefinition, run, receipts);
      if (!current || current.status !== "completed" || plannedBlock.status !== "blocked" || plannedBlock.reason !== "STOP_RULE" || plannedBlock.nodeId !== nodeId) {
        throw new FlowError("BLOCK_NOT_RESOLVED", "The stop-rule receipt changed. Inspect the run before continuing.");
      }
      if (failures.length || reviewedPredecessors !== true || typeof worktreeReview !== "string" || !worktreeReview.trim() || worktreeReview.length > 2000) {
        throw new FlowError("CONTINUE_REVIEW_REQUIRED", "Review the pinned worktree and completed predecessors before retrying the blocked node.");
      }
      if (workspace !== run.workspace || typeof workspace !== "string") throw new FlowError("RETRY_WORKSPACE_MISMATCH", "The retry must use the run's pinned workspace.");
      const predecessors = predecessorsOf(run.flowDefinition, nodeId);
      if (predecessors.some((parent) => !["completed", "skipped"].includes(receipts.find((item) => item.nodeId === parent)?.status))) {
        throw new FlowError("RETRY_PREDECESSOR_UNSAFE", "A predecessor is failed or missing. Inspect it before retrying.");
      }
      const node = run.flowDefinition.nodes.find((item) => item.id === nodeId);
      const attempt = current.attempt ?? 1;
      const approval = this.retryLimitDecision(node, attempt, userApproval);
      if (run.retry) throw new FlowError("RETRY_ALREADY_PENDING", "Complete the pending node retry before requesting another.");
      const fixNode = node.fixNode ? run.flowDefinition.nodes.find((item) => item.id === node.fixNode) : undefined;
      // Only an explicit output.status "fail" opens the fix; blocked and blocked_env keep the human path below.
      if (fixNode && typeof current.output?.status === "string" && current.output.status.toLowerCase() === "fail") {
        return this.openFixCycle(run, { node, fixNode, attempt, receipts, predecessors, reason: reason.trim(), worktreeReview, approval });
      }
      const plannedRetry = planFlowNext(run.flowDefinition, run, receipts.filter((item) => item.nodeId !== nodeId));
      if (plannedRetry.status !== "ready" || !plannedRetry.nodes.some((item) => item.id === nodeId)) {
        throw new FlowError("BLOCK_NOT_RESOLVED", "The node is not ready after reviewing its predecessors.");
      }
      const decision = { reason: reason.trim(), worktreeReview, reviewedNodeIds: predecessors, requestedAt: this.now(), ...approval };
      const archivedDecision = await this.stateStore.archiveFailedReceipt(current, decision);
      run.retry = { nodeId, attempt: attempt + 1, ...archivedDecision };
      run.blockHistory = [...(run.blockHistory ?? []), { ...run.block, resolution: reason.trim(), resolvedAt: this.now(), ...approval }];
      delete run.block;
      run.status = transitionRun(run.status, "continue");
      await this.stateStore.writeRun(run);
      await this.recordDispatches(run, plannedRetry.nodes.filter((item) => item.id === nodeId));
      return ackNext(run, nodeId, this.readyNodesWithAttempt(plannedRetry.nodes.filter((item) => item.id === nodeId), run));
    }
    if (failures.length) {
      if (reviewedPredecessors !== true || typeof worktreeReview !== "string" || !worktreeReview.trim() || worktreeReview.length > 2000) {
        throw new FlowError("CONTINUE_REVIEW_REQUIRED", "Review the pinned worktree and completed predecessors before continuing a failed node.");
      }
      const failed = failures[0];
      await this.retryNodeUnlocked(id, {
        nodeId: failed.nodeId, failedRecordedAt: failed.recordedAt, workspace,
        reviewedNodeIds: predecessorsOf(run.flowDefinition, failed.nodeId),
        worktreeReview, reason: reason.trim(), userApproval
      });
      const resumed = await this.stateStore.readRun(id);
      const plannedRetry = planFlowNext(resumed.flowDefinition, resumed, receipts.filter((receipt) => receipt.nodeId !== failed.nodeId));
      if (plannedRetry.status !== "ready") throw new FlowError("BLOCK_NOT_RESOLVED", "The failed node is still not ready after the retry review.");
      await this.recordDispatches(resumed, plannedRetry.nodes);
      return ackNext(resumed, failed.nodeId, this.readyNodesWithAttempt(plannedRetry.nodes, resumed));
    }
    const planned = planFlowNext(run.flowDefinition, run, receipts);
    if (planned.status === "blocked") throw new FlowError("BLOCK_NOT_RESOLVED", `The flow is still blocked: ${planned.reason}.`);
    if (planned.status === "stopped") throw new FlowError("RUN_STOP_RULE", "A stop rule applies. Inspect the run before continuing.");
    // A script node that passed after flow_block already has its receipt: continuing only unblocks the run.
    const blockedReceipt = receipts.find((item) => item.nodeId === run.block.nodeId);
    const latePass = run.flowDefinition.nodes.find((item) => item.id === run.block.nodeId)?.script && blockedReceipt?.status === "completed" && blockedReceipt.output?.status === "pass";
    if (run.block.nodeId && !latePass && planned.status === "ready" && !planned.nodes.some((node) => node.id === run.block.nodeId)) {
      throw new FlowError("BLOCK_NODE_NOT_READY", "The pending node is not ready. Inspect its dependencies before continuing.");
    }
    const blockedNodeId = run.block.nodeId;
    run.blockHistory = [...(run.blockHistory ?? []), { ...run.block, resolution: reason.trim(), resolvedAt: this.now() }];
    delete run.block;
    run.status = transitionRun(run.status, "continue");
    await this.stateStore.writeRun(run);
    if (planned.status === "ready") await this.recordDispatches(run, planned.nodes);
    return ackNext(run, blockedNodeId, planned.status === "ready" ? this.readyNodesWithAttempt(planned.nodes, run) : []);
  }

  startFixCycle(run, { node, fixNode, attempt, receipts, decision }) {
    const fixAttempt = (run.fixAttempts?.[fixNode.id] ?? 0) + 1;
    if (fixAttempt > 100) throw new FlowError("RETRY_LIMIT_REACHED", "The fix node has reached the maximum number of attempts.");
    if (node.script && attempt >= 100) throw new FlowError("RETRY_LIMIT_REACHED", "The script node has reached the maximum number of attempts.");
    const cycle = { verifyNodeId: node.id, fixNodeId: fixNode.id, verifyAttempt: attempt, fixAttempt, firstFixAttempt: fixAttempt, openedAt: this.now(), decision };
    const planned = planFlowNext(run.flowDefinition, { ...run, fixCycle: cycle }, this.effectiveReceipts({ fixCycle: cycle }, receipts));
    if (planned.status !== "ready" || !planned.nodes.some((item) => item.id === fixNode.id)) throw new FlowError("BLOCK_NOT_RESOLVED", "The fix node is not ready after reviewing its predecessors.");
    run.fixCycle = cycle;
    run.fixAttempts = { ...run.fixAttempts, [fixNode.id]: fixAttempt };
    if (run.nodeExecutions) run.nodeExecutions[fixNode.id] = { runtime: run.runtime, model: fixNode.model, effort: fixNode.effort ?? fixNode.variant ?? "medium", attempt: fixAttempt, selectedAt: this.now() };
    return planned.nodes;
  }

  async openFixCycle(run, { node, fixNode, attempt, receipts, predecessors, reason, worktreeReview, approval }) {
    const decision = { reason, worktreeReview, reviewedNodeIds: predecessors, requestedAt: this.now(), ...approval };
    const next = this.startFixCycle(run, { node, fixNode, attempt, receipts, decision });
    run.blockHistory = [...(run.blockHistory ?? []), { ...run.block, resolution: reason, resolvedAt: this.now(), ...approval }];
    delete run.block;
    run.status = transitionRun(run.status, "continue");
    await this.stateStore.writeRun(run);
    await this.recordDispatches(run, next);
    return ackNext(run, fixNode.id, this.readyNodesWithAttempt(next, run));
  }

  // Server-owned delivery time per (node, attempt), first record wins. Tolerates stores without dispatch support.
  // Best-effort: a failed write must never block flow_next, flow_continue or switch.
  async recordDispatches(run, nodes) {
    if (!this.stateStore.writeDispatch || !nodes.length) return;
    const dispatchedAt = this.now();
    for (const node of this.readyNodesWithAttempt(nodes, run)) {
      const attempt = node.attempt ?? 1;
      try {
        await this.stateStore.writeDispatch(run.id, node.id, attempt, { schemaVersion: "v1", runId: run.id, nodeId: node.id, attempt, dispatchedAt });
      } catch { /* timing is advisory; the node is still delivered */ }
    }
  }

  // Best-effort: any read failure or out-of-range attempt yields null timing; the checkpoint is never rejected for it.
  async serverTimingFor(runId, nodeId, attempt) {
    let dispatch;
    if (this.stateStore.readDispatch && Number.isInteger(attempt) && attempt >= 1 && attempt <= 100) {
      try { dispatch = await this.stateStore.readDispatch(runId, nodeId, attempt); } catch { dispatch = undefined; }
    }
    const checkpointedAt = this.now();
    const dispatchedAt = typeof dispatch?.dispatchedAt === "string" ? dispatch.dispatchedAt : null;
    const elapsed = dispatchedAt ? Date.parse(checkpointedAt) - Date.parse(dispatchedAt) : NaN;
    return { dispatchedAt, checkpointedAt, durationMs: Number.isInteger(elapsed) && elapsed >= 0 ? elapsed : null };
  }

  readyNodesWithAttempt(nodes, run) {
    return nodes.map((node) => {
      const selected = run.nodeExecutions?.[node.id];
      if (node.kind === "script") return { ...node, ...(run.retry?.nodeId === node.id ? { attempt: run.retry.attempt } : selected ? { attempt: selected.attempt } : {}) };
      const result = selected ? { ...node, runtime: selected.runtime, executor: selected.runtime, model: selected.model,
        effort: selected.effort, attempt: selected.attempt } : node;
      if (run.retry?.nodeId !== node.id) return run.fixCycle?.fixNodeId === node.id ? { ...result, attempt: run.fixCycle.fixAttempt } : result;
      const definition = run.flowDefinition?.nodes?.find((item) => item.id === node.id) ?? node;
      const retryModel = retryModelFor(definition, run);
      return { ...result, attempt: run.retry.attempt, ...(retryModel ? { model: retryModel } : {}) };
    });
  }

  async transitionUnlocked(id, action) {
    if (["block", "continue"].includes(action)) throw new FlowError("INVALID_LIFECYCLE_TRANSITION", "Use flow_block or flow_continue with a reason.");
    const existing = await this.stateStore.readRun(id).catch((error) => {
      if (error.code === "ENOENT") throw new FlowError("RUN_NOT_FOUND", "The requested run does not exist.");
      throw error;
    });
    if (action === "complete" && existing.flowDefinition?.nodes) {
      const planned = await this.planNextForRun(existing);
      if (planned.result.status !== "done") throw new FlowError("RUN_NOT_COMPLETE", "A flow run can complete only after every required node is completed or skipped.");
    }
    const run = { ...existing, status: transitionRun(existing.status, action) };
    await this.stateStore.writeRun(run);
    return publicRun(run);
  }

  checkpoint(id, receipt) { return this.lockRun(id, () => this.checkpointUnlocked(id, receipt)); }

  async checkpointUnlocked(id, receipt) {
    const run = await this.stateStore.readRun(id).catch((error) => {
      if (error.code === "ENOENT") throw new FlowError("RUN_NOT_FOUND", "The requested run does not exist.");
      throw error;
    });
    if (["stopped", "completed", "failed"].includes(run.status)) {
      throw new FlowError("RUN_NOT_ACTIVE", "Cannot checkpoint a terminal run.");
    }
    if (run.status === "paused") throw new FlowError("RUN_PAUSED", "Resume the run before checkpointing a node.");
    if (run.status === "blocked") throw new FlowError("RUN_BLOCKED", `Resolve the block before checkpointing: ${run.block?.reason ?? "unknown reason"}`);
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) throw new FlowError("INVALID_RECEIPT", "Receipt must be a JSON object.");
    if (receipt.runId !== id) throw new FlowError("INVALID_RECEIPT", "Receipt runId does not match the target run.");
    if (receipt.reusedFrom !== undefined) throw new FlowError("INVALID_RECEIPT", "Only flow-server may create a reused receipt.");
    if (receipt.serverTiming !== undefined) throw new FlowError("INVALID_RECEIPT", "serverTiming is recorded by flow-server only.");
    if (run.flowDefinition?.nodes?.find((item) => item.id === receipt.nodeId)?.script) throw new FlowError("SCRIPT_NODE_CHECKPOINT_FORBIDDEN", "Script nodes are run by flow-server (flow_run_script); agents cannot checkpoint them.");
    if (receipt.validation !== undefined) throw new FlowError("INVALID_RECEIPT", "Deterministic validation is recorded by flow-server only.");
    const healed = await this.healFixCycle(run);
    if (healed && receipt.nodeId === healed.fixNodeId && (receipt.attempt ?? 1) === healed.attempt) return ackRun(run, { nodeId: receipt.nodeId, attempt: healed.attempt });
    const cycle = run.fixCycle;
    if (cycle && (receipt.nodeId !== cycle.fixNodeId || (receipt.attempt ?? 1) !== cycle.fixAttempt)) {
      throw new FlowError("RETRY_ATTEMPT_REQUIRED", "Checkpoint the pending fix node with its required attempt number first.");
    }
    if (run.retry && (receipt.nodeId !== run.retry.nodeId || receipt.attempt !== run.retry.attempt)) {
      throw new FlowError("RETRY_ATTEMPT_REQUIRED", "Checkpoint the pending retry node with its required attempt number first.");
    }
    const selectedExecution = run.nodeExecutions?.[receipt.nodeId];
    if (run.fallbackExecutions && !selectedExecution) throw new FlowError("NODE_EXECUTION_NOT_SELECTED", "Call flow_next to record the node execution before checkpointing.");
    if (selectedExecution && receipt.runtime !== selectedExecution.runtime) throw new FlowError("NODE_RUNTIME_MISMATCH", "The receipt runtime must match the selected node runtime.");
    if (selectedExecution && !run.retry && (receipt.attempt ?? 1) !== selectedExecution.attempt) throw new FlowError("RETRY_ATTEMPT_REQUIRED", "The receipt attempt must match the selected node attempt.");
    if (run.flowDefinition?.nodes) {
      if (receipt.status === "skipped") throw new FlowError("SCHEDULER_OWNS_SKIPS", "Conditional skips are recorded by flow_next, not by node agents.");
      const planned = await this.planNextForRun(run);
      if (planned.result.status !== "ready" || !planned.result.nodes.some((node) => node.id === receipt.nodeId)) {
        throw new FlowError("NODE_NOT_READY", "The node is not ready under the pinned flow dependencies, conditions, and stop rules.");
      }
      const node = run.flowDefinition.nodes.find((item) => item.id === receipt.nodeId);
      if (receipt.status === "completed" && node?.model) {
        const retryModel = run.retry?.nodeId === node.id ? retryModelFor(node, run) : undefined;
        const expectedModel = retryModel ?? selectedExecution?.model ?? node.model;
        const actualModel = receipt.model;
        const modelMatches = actualModel === expectedModel || actualModel === expectedModel.split("/").at(-1);
        if (!modelMatches) throw new FlowError("NODE_MODEL_MISMATCH", "A completed node must record its configured model in the receipt.");
        const expectedEffort = selectedExecution?.effort ?? node.effort ?? node.variant;
        if (expectedEffort && receipt.effort !== expectedEffort) throw new FlowError("NODE_EFFORT_MISMATCH", "A completed node must record its configured effort in the receipt.");
      }
      if (receipt.status === "completed" && node?.outputSchema) {
        if (receipt.output === undefined) throw new FlowError("OUTPUT_SCHEMA_MISMATCH", "This node requires receipt.output matching its configured outputSchema.");
        const validation = validateOutput(receipt.output, node.outputSchema);
        if (!validation.valid) throw new FlowError("OUTPUT_SCHEMA_MISMATCH", `Node output does not match outputSchema at ${validation.path}.`);
      }
    }
    this.validateReceiptEvidence(receipt);
    const hasReportPath = typeof receipt.output === "object" && receipt.output !== null && !Array.isArray(receipt.output) && Object.hasOwn(receipt.output, "reportPath");
    const hasReportHash = typeof receipt.output === "object" && receipt.output !== null && !Array.isArray(receipt.output) && Object.hasOwn(receipt.output, "reportSha256");
    if (hasReportPath || hasReportHash) {
      if (!hasReportPath || !hasReportHash) throw new FlowError("INVALID_RECEIPT", "reportPath and reportSha256 must be supplied together.");
      let report;
      try { report = await this.stateStore.readReport(id, receipt.output.reportPath); }
      catch { throw new FlowError("REPORT_INVALID", "The referenced report is missing or invalid."); }
      if (report.reportSha256 !== receipt.output.reportSha256) throw new FlowError("REPORT_HASH_MISMATCH", "The referenced report digest does not match the stored report.");
    }
    const serverTiming = await this.serverTimingFor(id, receipt.nodeId, receipt.attempt ?? 1);
    // A fix that does not report status "fixed" never reopens the verify: it is recorded as failed and blocks for the human path.
    const isFix = Boolean(cycle) && receipt.nodeId === cycle.fixNodeId;
    const fixReported = typeof receipt.output?.status === "string" ? receipt.output.status.toLowerCase() : undefined;
    const notFixed = isFix && receipt.status === "completed" && fixReported !== "fixed";
    const recorded = notFixed ? { ...receipt, status: "failed", summary: receipt.summary ?? `Fix reported status ${fixReported ?? "missing"}; the verify was not reopened.` } : receipt;
    if (isFix) await this.archivePreviousFix(run);
    await this.stateStore.writeReceipt({ ...recorded, serverTiming });
    const hadRetry = Boolean(run.retry);
    if (hadRetry) {
      delete run.retry;
    }
    const fixed = isFix && recorded.status === "completed";
    if (fixed) await this.closeFixCycle(run);
    if (recorded.status === "failed") {
      run.status = transitionRun(run.status, "block");
      const details = typeof recorded.summary === "string" && recorded.summary.trim() ? recorded.summary.trim()
        : typeof recorded.output?.reason === "string" && recorded.output.reason.trim() ? recorded.output.reason.trim() : undefined;
      run.block = { reason: "NODE_FAILED", nodeId: receipt.nodeId, recordedAt: this.now(), ...(details ? { details: details.slice(0, 2000) } : {}) };
    }
    if (recorded.status === "failed" || hadRetry || fixed) await this.stateStore.writeRun(run);
    return ackRun(run, { nodeId: receipt.nodeId, attempt: receipt.attempt ?? selectedExecution?.attempt });
  }

  // Runs a pinned script node. The run lock is held only for validation and for recording, never while the process runs.
  async runScript(id, nodeId) {
    const key = `${id}:${nodeId}`;
    const prepared = await this.lockRun(id, async () => {
      const run = await this.stateStore.readRun(id).catch((error) => {
        if (error.code === "ENOENT") throw new FlowError("RUN_NOT_FOUND", "The requested run does not exist.");
        throw error;
      });
      if (run.status !== "running") throw new FlowError("RUN_NOT_ACTIVE", "A script node can run only while its run is running.");
      const node = run.flowDefinition?.nodes?.find((item) => item.id === nodeId);
      if (!node) throw new FlowError("NODE_NOT_FOUND", "The node is not in the pinned flow definition.");
      if (!node.script) throw new FlowError("NODE_NOT_SCRIPT", "This node is not a script node.");
      if (this.scriptsInFlight.has(key)) throw new FlowError("SCRIPT_BUSY", "This script node is already running.");
      if (node.fixNode) await this.healFixCycle(run);
      const planned = await this.planNextForRun(run);
      if (planned.result.status !== "ready" || !planned.result.nodes.some((item) => item.id === nodeId)) {
        throw new FlowError("NODE_NOT_READY", "The node is not ready under the pinned flow dependencies, conditions, and stop rules.");
      }
      const selected = run.nodeExecutions?.[nodeId];
      if (run.fallbackExecutions && !selected) throw new FlowError("NODE_EXECUTION_NOT_SELECTED", "Call flow_next to record the node execution before running the script.");
      if (!run.scriptPolicy) throw new FlowError("FLOW_SCRIPT_POLICY_REQUIRED", "This run has no pinned policy.scripts.");
      this.scriptsInFlight.add(key);
      return { script: structuredClone(node.script), workspace: run.workspace, policy: structuredClone(run.scriptPolicy),
        attempt: run.retry?.nodeId === nodeId ? run.retry.attempt : selected?.attempt ?? 1, runtime: selected?.runtime ?? run.runtime };
    });
    try {
      const result = await this.scriptRunner.run({ script: prepared.script, workspace: prepared.workspace, policy: prepared.policy });
      return await this.lockRun(id, () => this.recordScriptResult(id, nodeId, prepared, result));
    } finally {
      this.scriptsInFlight.delete(key);
    }
  }

  async recordScriptResult(id, nodeId, { attempt, runtime }, result) {
    const run = await this.stateStore.readRun(id);
    const node = run.flowDefinition.nodes.find((item) => item.id === nodeId);
    const runMoved = run.status !== "running"; // e.g. flow_block, pause or stop arrived while the script ran
    if ((await this.stateStore.listReceipts(id)).some((item) => item.nodeId === nodeId && (item.attempt ?? 1) === attempt)) throw new FlowError("NODE_NOT_READY", "The node already has a receipt for this attempt.");
    const completed = result.outcome === "completed";
    const passed = completed && result.output.status === "pass";
    const notRun = !completed && ["SCRIPT_SPAWN_FAILED", "SCRIPT_WORKSPACE_MISSING"].includes(result.code);
    const receipt = {
      schemaVersion: "v1", runId: id, nodeId, status: completed ? "completed" : "failed", recordedAt: this.now(), attempt, runtime,
      durationMs: Math.min(result.durationMs, 604800000),
      validation: { mode: "deterministic", result: passed ? "passed" : notRun ? "not-run" : "failed" },
      summary: completed ? `Script ${result.output.status} (exit ${result.output.exitCode})` : `${result.code}: ${result.message}`,
      output: completed ? result.output : { code: result.code, ...result.output }
    };
    this.validateReceiptEvidence(receipt);
    const serverTiming = await this.serverTimingFor(id, nodeId, attempt);
    await this.stateStore.writeReceipt({ ...receipt, serverTiming });
    const attemptRecorded = node.fixNode && this.finishScriptAttempt(run, node, attempt);
    if (runMoved) {
      // Keep the evidence but do not reopen or advance the run; a blocked run on this node takes the script outcome as its block reason.
      if (run.status === "blocked" && run.block?.nodeId === nodeId && !passed) {
        run.block = scriptBlock(receipt, this.now());
        await this.stateStore.writeRun(run);
      } else if (attemptRecorded) await this.stateStore.writeRun(run);
      const moved = completed ? { status: result.output.status, exitCode: result.output.exitCode } : { code: result.code };
      return { ...ackRun(run, { nodeId, attempt }), script: moved, recorded: true, runStatusChanged: true };
    }
    if (!node.fixNode) delete run.retry;
    if (!passed) {
      if (completed && node.fixNode) {
        if (!run.retry && !run.fixCycle) {
          const receipts = this.effectiveReceipts(run, await this.stateStore.listReceipts(id));
          this.applyScriptFixFailure(run, node, receipt, receipts);
        }
      } else {
        run.status = transitionRun(run.status, "block");
        run.block = scriptBlock(receipt, this.now());
      }
    }
    await this.stateStore.writeRun(run);
    const summary = completed ? { status: result.output.status, exitCode: result.output.exitCode, ...(result.output.failedStep ? { failedStep: result.output.failedStep } : {}) } : { code: result.code };
    return { ...ackRun(run, { nodeId, attempt }), script: summary };
  }

  finishScriptAttempt(run, node, attempt) {
    const retryFinished = run.retry?.nodeId === node.id && run.retry.attempt === attempt;
    if (retryFinished) delete run.retry;
    const selected = run.nodeExecutions?.[node.id];
    if (!selected || selected.attempt === attempt) return retryFinished;
    selected.attempt = attempt;
    return true;
  }

  applyScriptFixFailure(run, node, receipt, receipts) {
    const planned = planFlowNext(run.flowDefinition, run, receipts);
    if (planned.status === "stopped") {
      run.status = transitionRun(run.status, "stop");
      run.stop = planned.stop;
      return;
    }
    const attempt = receipt.attempt ?? 1;
    const maxRetries = node.retry ?? DEFAULT_RETRIES;
    const { failedStep, exitCode } = receipt.output;
    const failure = `${node.id} failed at step ${failedStep} (exit ${exitCode})`;
    const fixNode = run.flowDefinition.nodes.find((item) => item.id === node.fixNode);
    const decision = { reason: `Automatic fix after ${failure}.`, reviewedNodeIds: predecessorsOf(run.flowDefinition, node.id), requestedAt: this.now() };
    let details;
    let limitReached = attempt > maxRetries;
    if (limitReached) {
      details = `The retry limit (${maxRetries}) was reached.`;
    } else {
      try {
        this.startFixCycle(run, { node, fixNode, attempt, receipts, decision });
        return;
      } catch (error) {
        if (error.code !== "RETRY_LIMIT_REACHED" && error.code !== "BLOCK_NOT_RESOLVED") throw error;
        limitReached = error.code === "RETRY_LIMIT_REACHED";
        details = error.message;
      }
    }
    run.status = transitionRun(run.status, "block");
    run.block = {
      reason: "STOP_RULE", nodeId: node.id, status: limitReached ? "fix_limit_reached" : "script_failed",
      details: `Script ${failure}. ${details}`,
      next: limitReached ? "Inspect the failure and ask the user for approval before calling flow_continue." : "Inspect predecessors, then call flow_continue.",
      recordedAt: this.now()
    };
  }

  async recoverScriptFixResult(run, stored) {
    const receipts = this.effectiveReceipts(run, stored);
    const receipt = receipts.find((item) =>
      (!run.retry || run.retry.nodeId === item.nodeId)
      && (item.status === "failed" || item.output?.status === "fail")
      && run.flowDefinition.nodes.some((node) => node.id === item.nodeId && node.script && node.fixNode));
    if (!receipt) return;
    const node = run.flowDefinition.nodes.find((item) => item.id === receipt.nodeId);
    this.finishScriptAttempt(run, node, receipt.attempt ?? 1);
    if (receipt.status === "failed") {
      run.status = transitionRun(run.status, "block");
      run.block = scriptBlock(receipt, this.now());
    } else this.applyScriptFixFailure(run, node, receipt, receipts);
    await this.stateStore.writeRun(run);
  }

  validateReceiptEvidence(receipt) {
    const allowed = new Set(["schemaVersion", "runId", "nodeId", "status", "recordedAt", "summary", "output", "redactions", "attempt", "durationMs", "agent", "runtime", "model", "effort", "tokenUsage", "orchestratorTokenUsage", "skills", "validation", "signals", "reusedFrom"]);
    const validBase = receipt && typeof receipt === "object" && !Array.isArray(receipt)
      && Object.keys(receipt).every((key) => allowed.has(key))
      && receipt.schemaVersion === "v1"
      && typeof receipt.runId === "string" && /^run_[a-z0-9-]{1,63}$/.test(receipt.runId)
      && typeof receipt.nodeId === "string" && /^[a-z][a-z0-9_-]{0,62}$/.test(receipt.nodeId)
      && ["completed", "failed", "skipped"].includes(receipt.status)
      && isRfc3339DateTime(receipt.recordedAt);
    if (!validBase) throw new FlowError("INVALID_RECEIPT", "Receipt does not match the v1 contract.");
    if (receipt.summary !== undefined && (typeof receipt.summary !== "string" || receipt.summary.length > 4000)) throw new FlowError("INVALID_RECEIPT", "Receipt summary is invalid.");
    if (receipt.output !== undefined) {
      let serialized;
      try { serialized = JSON.stringify(receipt.output); } catch { throw new FlowError("INVALID_RECEIPT", "Receipt output must be JSON-safe."); }
      if (serialized === undefined || Buffer.byteLength(serialized) > 64 * 1024) throw new FlowError("INVALID_RECEIPT", "Receipt output must be valid JSON up to 64 KiB.");
      const hasReportPath = receipt.output && typeof receipt.output === "object" && !Array.isArray(receipt.output) && Object.hasOwn(receipt.output, "reportPath");
      const hasReportHash = receipt.output && typeof receipt.output === "object" && !Array.isArray(receipt.output) && Object.hasOwn(receipt.output, "reportSha256");
      if (hasReportPath || hasReportHash) {
        if (!hasReportPath || !hasReportHash || typeof receipt.output.reportPath !== "string"
          || !/^reports\/[a-z][a-z0-9_-]{0,62}\.json$/.test(receipt.output.reportPath)
          || typeof receipt.output.reportSha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.output.reportSha256)
          || typeof receipt.output.summary !== "string" || receipt.output.summary.length > 4000 || Buffer.byteLength(serialized) > 8 * 1024) {
          throw new FlowError("INVALID_RECEIPT", "Referenced report outputs require a bounded summary, valid path, and SHA-256 digest.");
        }
      }
    }
    if (receipt.reusedFrom !== undefined) {
      const reusedFrom = receipt.reusedFrom;
      const valid = reusedFrom && typeof reusedFrom === "object" && !Array.isArray(reusedFrom)
        && Object.keys(reusedFrom).length === 3 && Object.keys(reusedFrom).every((key) => ["runId", "nodeId", "contextHash"].includes(key))
        && typeof reusedFrom.runId === "string" && /^run_[a-z0-9-]{1,63}$/.test(reusedFrom.runId)
        && typeof reusedFrom.nodeId === "string" && /^[a-z][a-z0-9_-]{0,62}$/.test(reusedFrom.nodeId)
        && typeof reusedFrom.contextHash === "string" && /^[a-f0-9]{64}$/.test(reusedFrom.contextHash);
      if (!valid) throw new FlowError("INVALID_RECEIPT", "Receipt reuse provenance is invalid.");
    }
    if (receipt.redactions !== undefined && (!Number.isInteger(receipt.redactions) || receipt.redactions < 0)) throw new FlowError("INVALID_RECEIPT", "Receipt redactions is invalid.");
    if (receipt.attempt !== undefined && (!Number.isInteger(receipt.attempt) || receipt.attempt < 1 || receipt.attempt > 100)) throw new FlowError("INVALID_RECEIPT", "Receipt attempt must be from 1 to 100.");
    if (receipt.durationMs !== undefined && (!Number.isInteger(receipt.durationMs) || receipt.durationMs < 0 || receipt.durationMs > 604800000)) throw new FlowError("INVALID_RECEIPT", "Receipt durationMs is invalid.");
    if (receipt.agent !== undefined && (typeof receipt.agent !== "string" || receipt.agent.length > 128)) throw new FlowError("INVALID_RECEIPT", "Receipt agent is invalid.");
    if (receipt.runtime !== undefined && !["codex", "claude"].includes(receipt.runtime)) throw new FlowError("INVALID_RECEIPT", "Receipt runtime is invalid.");
    if (receipt.model !== undefined && (typeof receipt.model !== "string" || receipt.model.length > 256)) throw new FlowError("INVALID_RECEIPT", "Receipt model is invalid.");
    if (receipt.effort !== undefined && !["low", "medium", "high", "xhigh", "max", "ultra"].includes(receipt.effort)) throw new FlowError("INVALID_RECEIPT", "Receipt effort is invalid.");
    for (const usageField of ["tokenUsage", "orchestratorTokenUsage"]) if (receipt[usageField] !== undefined) {
      const usage = receipt[usageField];
      const valid = usage && typeof usage === "object" && !Array.isArray(usage)
        && Object.keys(usage).length === 2
        && Object.keys(usage).every((key) => ["inputTokens", "outputTokens"].includes(key))
        && [usage.inputTokens, usage.outputTokens].every((value) => Number.isInteger(value) && value >= 0 && value <= 1_000_000_000);
      if (!valid) throw new FlowError("INVALID_RECEIPT", `Receipt ${usageField} is invalid.`);
    }
    if (receipt.skills !== undefined && (!Array.isArray(receipt.skills) || receipt.skills.length > 32 || receipt.skills.some((skill) => typeof skill !== "string" || skill.length > 128))) throw new FlowError("INVALID_RECEIPT", "Receipt skills are invalid.");
    if (receipt.validation !== undefined) {
      const valid = receipt.validation && typeof receipt.validation === "object" && !Array.isArray(receipt.validation)
        && Object.keys(receipt.validation).every((key) => ["mode", "result"].includes(key))
        && receipt.validation.mode === "deterministic" && ["passed", "failed", "not-run"].includes(receipt.validation.result);
      if (!valid) throw new FlowError("INVALID_RECEIPT", "Receipt validation is invalid.");
    }
    if (receipt.signals !== undefined) {
      if (!Array.isArray(receipt.signals) || receipt.signals.length > 32) throw new FlowError("INVALID_RECEIPT", "Receipt signals are invalid.");
      for (const signal of receipt.signals) {
        const valid = signal && typeof signal === "object" && !Array.isArray(signal)
          && Object.keys(signal).every((key) => ["severity", "code", "reason", "affectsRun"].includes(key))
          && ["info", "warning", "critical"].includes(signal.severity)
          && typeof signal.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(signal.code)
          && typeof signal.reason === "string" && signal.reason.length >= 1 && signal.reason.length <= 1000
          && signal.affectsRun === false;
        if (!valid) throw new FlowError("INVALID_RECEIPT", "Review signals must be bounded, advisory, and unable to affect the run.");
      }
    }
  }

  next(id) { return this.lockRun(id, () => this.nextUnlocked(id)); }

  async nextUnlocked(id) {
    let run = await this.stateStore.readRun(id).catch((error) => {
      if (error.code === "ENOENT") throw new FlowError("RUN_NOT_FOUND", "The requested run does not exist.");
      throw error;
    });
    let stored;
    if (run.status === "running") {
      await this.healFixCycle(run);
      const recoverScript = !run.fixCycle && run.flowDefinition?.nodes?.some((node) => node.script && node.fixNode);
      if (run.retry || recoverScript) stored = await this.stateStore.listReceipts(id);
      if (run.retry) {
        const current = stored.find((item) => item.nodeId === run.retry.nodeId);
        if (current && current.status !== "failed" && current.attempt === run.retry.attempt) {
          delete run.retry;
          await this.stateStore.writeRun(run);
        }
      }
      if (recoverScript) await this.recoverScriptFixResult(run, stored);
    }
    if (run.status === "completed") return { status: "done", nodes: [] };
    if (["stopped", "failed"].includes(run.status)) return { status: "blocked", reason: "RUN_TERMINAL", runStatus: run.status, ...(run.stop ? { stop: run.stop } : {}) };
    if (run.status === "paused") return { status: "blocked", reason: "RUN_PAUSED", runStatus: run.status };
    if (run.status === "blocked") return { status: "blocked", reason: run.block?.reason ?? "RUN_BLOCKED", nodeId: run.block?.nodeId, ...(run.block?.status ? { block: { nodeId: run.block.nodeId, status: run.block.status, next: run.block.next } } : {}), ...(run.block?.details ? { details: run.block.details } : {}), runStatus: run.status,
      action: run.block?.reason === "RATE_LIMIT"
        ? run.executionProfileId && run.availableExecutionProfiles?.some(({ id }) => id !== run.executionProfileId)
          ? "Inspect this run and node with flow_retry_inspect. Review the pinned worktree and predecessors, then call flow_switch_runtime with a different available executionProfileId to update this and all remaining nodes."
          : run.fallbackExecutions?.[run.block.nodeId]
          ? "Inspect this run and node with flow_retry_inspect. If its pinned fallback is valid and the worktree and predecessors are safe, call flow_switch_runtime; otherwise leave the run blocked and report why."
          : "No fallback runtime is pinned for this node. Do not switch runtime. Continue this run only after the primary provider access is restored; otherwise leave it blocked and report that it cannot resume yet."
        : "Resolve the issue, then call flow_continue." };
    if (run.status === "created") {
      run = { ...run, status: transitionRun(run.status, "start") };
      await this.stateStore.writeRun(run);
    }
    if (!run.flowDefinition?.nodes) throw new FlowError("FLOW_DEFINITION_NOT_FOUND", "This run has no pinned flow definition.");
    const { result, skippedNodeIds } = await this.planNextForRun(run, stored);
    if (result.status === "stopped") {
      run = { ...run, status: transitionRun(run.status, "stop") };
      run.stop = result.stop;
      await this.stateStore.writeRun(run);
    } else if (result.status === "blocked") {
      run = { ...run, status: transitionRun(run.status, "block"), block: { reason: result.reason, ...(result.nodeId ? { nodeId: result.nodeId } : {}), ...(result.block ? { status: result.block.status, next: result.block.next } : {}), recordedAt: this.now() } };
      await this.stateStore.writeRun(run);
    } else if (result.status === "done") {
      run = { ...run, status: transitionRun(run.status, "complete") };
      await this.stateStore.writeRun(run);
    } else if (result.status === "ready") {
      let changed = false;
      if (run.fallbackExecutions || run.executionProfileSnapshot) {
        for (const node of result.nodes) if (!run.nodeExecutions[node.id]) {
          run.nodeExecutions[node.id] = { runtime: run.runtime, model: node.model, effort: node.effort ?? node.variant ?? "medium",
            attempt: 1, selectedAt: this.now() };
          changed = true;
        }
      }
      if (await this.reverifySkills(run, result.nodes)) changed = true;
      run.skillCapabilityWarnings ??= {};
      for (const node of result.nodes) if (node.skillWarnings?.length) {
        run.skillCapabilityWarnings[node.id] = node.skillWarnings;
        changed = true;
      }
      if (run.flowDefinition?.taskContext === "once" && !run.taskContextDelivered) {
        run.taskContextDelivered = true;
        changed = true;
      }
      if (changed) await this.stateStore.writeRun(run);
      await this.recordDispatches(run, result.nodes);
    }
    return { ...result, ...(result.status === "ready" ? { nodes: this.readyNodesWithAttempt(result.nodes, run) } : {}), ...(skippedNodeIds.length ? { skipped: skippedNodeIds } : {}) };
  }

  // Re-checks the Skills of the nodes about to run against the pinned resolution. A Skill that vanished fails this call
  // (run state untouched, so flow_next can be retried once it is restored); a changed SKILL.md is recorded with both hashes.
  async reverifySkills(run, nodes) {
    const resolution = run.skillResolution;
    if (!resolution) return false;
    const names = [...new Set(nodes.flatMap((node) => node.skills ?? []))].filter((name) => resolution.skills[name]);
    const missing = [];
    const updates = [];
    for (const name of names) {
      const found = await locateSkill(name, resolution.roots);
      if (!found) { missing.push({ skill: name, nodes: nodes.filter((node) => node.skills?.includes(name)).map((node) => node.id), reason: "not found" }); continue; }
      updates.push({ name, found, sha256: await hashSkillFile(found.path) });
    }
    if (missing.length) throw skillMissingError(missing, resolution.roots);
    let changed = false;
    for (const { name, found, sha256 } of updates) {
      const entry = resolution.skills[name];
      if (entry.sha256 === sha256 && entry.path === found.path) continue;
      if (entry.sha256 !== sha256) {
        (resolution.changes ??= []).push({ skill: name, previousSha256: entry.sha256, sha256, recordedAt: this.now() });
        entry.previousSha256 = entry.sha256;
      }
      Object.assign(entry, { path: found.path, root: found.root, sha256 });
      changed = true;
    }
    for (const node of nodes) if (node.skillPaths) node.skillPaths = node.skillPaths.map(({ name }) => ({ name, path: resolution.skills[name].path, sha256: resolution.skills[name].sha256 }));
    return changed;
  }

  async planNextForRun(run, storedReceipts) {
    const stored = this.effectiveReceipts(run, storedReceipts ?? await this.stateStore.listReceipts(run.id));
    const receipts = run.retry && stored.some((item) => item.nodeId === run.retry.nodeId && item.attempt !== run.retry.attempt)
      ? stored.filter((item) => item.nodeId !== run.retry.nodeId) : stored;
    const planned = planFlowNext(run.flowDefinition, run, receipts);
    const skippedNodeIds = [];
    for (const skipped of planned.skipped ?? []) {
      const node = run.flowDefinition.nodes.find((item) => item.id === skipped.nodeId);
      const receipt = {
        schemaVersion: "v1", runId: run.id, nodeId: skipped.nodeId, status: "skipped", recordedAt: this.now(),
        summary: skipped.summary
      };
      this.validateReceiptEvidence(receipt);
      await this.stateStore.writeReceipt(receipt);
      skippedNodeIds.push(skipped.nodeId);
    }
    const allStored = skippedNodeIds.length ? this.effectiveReceipts(run, await this.stateStore.listReceipts(run.id)) : receipts;
    const allReceipts = run.retry && allStored.some((item) => item.nodeId === run.retry.nodeId && item.attempt !== run.retry.attempt)
      ? allStored.filter((item) => item.nodeId !== run.retry.nodeId) : allStored;
    const result = skippedNodeIds.length ? planFlowNext(run.flowDefinition, run, allReceipts) : planned;
    return { result, skippedNodeIds };
  }

  async audit(id) {
    await this.get(id);
    const run = await this.stateStore.readRun(id);
    const receipts = await this.stateStore.listReceipts(id);
    const retryHistory = this.stateStore.listArchivedReceipts ? await this.stateStore.listArchivedReceipts(id) : [];
    const reportFindings = [];
    for (const receipt of receipts) {
      const output = receipt.output;
      if (!output?.reportPath || !output.reportSha256) continue;
      const integrity = await this.stateStore.verifyReport(id, output.reportPath, output.reportSha256);
      if (!integrity.valid) reportFindings.push({ code: integrity.code, nodeId: receipt.nodeId, reportPath: output.reportPath });
    }
    const findings = receipts
      .filter((receipt) => receipt.status === "failed")
      .map((receipt) => ({ code: "NODE_FAILED", nodeId: receipt.nodeId }));
    findings.push(...reportFindings);
    if (!run.flowDefinition?.nodes) findings.push({ code: "FLOW_DEFINITION_MISSING" });
    else {
      const recorded = new Set(receipts.map((receipt) => receipt.nodeId));
      const fixIds = fixNodeIds(run.flowDefinition);
      for (const node of run.flowDefinition.nodes) {
        if (!recorded.has(node.id) && !fixIds.has(node.id)) findings.push({ code: "NODE_EVIDENCE_MISSING", nodeId: node.id });
      }
    }
    if (run.status === "failed") findings.push({ code: "RUN_FAILED" });
    if (run.status === "stopped") findings.push({ code: "RUN_STOPPED" });
    if (run.status === "blocked") findings.push({ code: "RUN_BLOCKED", ...(run.block?.nodeId ? { nodeId: run.block.nodeId } : {}), reason: run.block?.reason });
    if (!["completed", "failed", "stopped"].includes(run.status)) findings.push({ code: "RUN_INCOMPLETE" });
    const result = run.status === "failed" || receipts.some((receipt) => receipt.status === "failed") ? "failed"
      : run.status === "completed" && run.flowDefinition?.nodes && findings.length === 0 ? "passed" : "incomplete";
    return { schemaVersion: "v1", runId: id, result, findings,
      ...(run.skillCapabilityWarnings && Object.keys(run.skillCapabilityWarnings).length ? { warnings: Object.entries(run.skillCapabilityWarnings).flatMap(([nodeId, items]) => items.map((item) => ({ nodeId, ...item }))) } : {}),
      ...(receipts.some((receipt) => receipt.reusedFrom) ? { reusedReceipts: receipts.filter((receipt) => receipt.reusedFrom).map((receipt) => ({ nodeId: receipt.nodeId, ...receipt.reusedFrom })) } : {}),
      ...(run.skillResolution ? { skillResolution: run.skillResolution } : {}),
      ...(run.executionHistory?.length ? { executionHistory: run.executionHistory } : {}),
      ...(run.blockHistory?.length ? { blockHistory: run.blockHistory } : {}),
      ...(retryHistory.length ? { retryHistory: retryHistory.map((receipt) => ({ nodeId: receipt.nodeId, attempt: receipt.attempt ?? 1, status: receipt.status,
        ...(wasBlockedForRetry(run.flowDefinition, receipt) ? { stopRuleBlocked: true } : {}),
        recordedAt: receipt.recordedAt, ...(receipt.serverTiming ? { serverTiming: receipt.serverTiming } : {}), reason: receipt.retryDecision?.reason, reviewedNodeIds: receipt.retryDecision?.reviewedNodeIds,
        ...(receipt.retryDecision?.userApproval ? { userApproval: receipt.retryDecision.userApproval, approvedAt: receipt.retryDecision.approvedAt } : {}) })) } : {}) };
  }
}
