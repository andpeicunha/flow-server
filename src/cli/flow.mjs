#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolveStateDir } from "../core/state-dir.js";
import { postLong } from "../core/local-http.js";

const commands = new Set(["help", "list", "flows", "select", "start", "next", "lifecycle", "inspect", "retry-inspect", "block", "switch-runtime", "continue", "checkpoint", "run-script", "audit", "review"]);

function usage() {
  return "Usage: flow <help|flows|list|select|start|next|lifecycle|inspect|retry-inspect|block|switch-runtime|continue|checkpoint|run-script|audit|review> [options]";
}

function help() {
  return `Flow CLI commands:
  flow inspect <run-id>
  flow retry-inspect <run-id> <node-id>
  flow next <run-id>
  flow run-script <run-id> <node-id>
  flow block <run-id> <node-id> --reason "..." [--rate-limit]
  flow switch-runtime <run-id> <node-id> --execution-profile <id> --reason "..." --workspace <path> --worktree-review "..." --reviewed-predecessors
  flow continue <run-id> --reason "..." [--workspace <path> --worktree-review "..." --reviewed-predecessors] [--user-approval "<user text, only after retry limit>"]
  flow start --flow <id> --workspace <path> --mode guided [--reuse-from <run-id> --reuse-nodes <id,id,...>]

Rate-limit recovery:
  1. If not already blocked, record a real provider limit with flow block --rate-limit.
  2. Confirm status, RATE_LIMIT reason, and pending node with flow inspect.
  3. Run flow retry-inspect for that node. Check availableExecutionProfiles and currentSourceExecutionProfiles (current source, not pinned),
     selectedExecution, every predecessor receipt, otherFailures, retryPending,
     and the actual pinned worktree for partial changes.
  4. When another execution profile is available, select it with
     --execution-profile. The switch applies to this and all remaining nodes.
     Otherwise use a configured fallbackExecution when available.
  5. If neither option exists, do not switch or start a replacement run.
     Continue the same run only after primary provider access is restored.

These commands use the local flow service. Mutations follow the same service
checks as MCP operations.`;
}

function parse(argumentsList) {
  const values = {};
  const positional = [];
  for (let index = 0; index < argumentsList.length; index += 1) {
    const item = argumentsList[index];
    if (!item.startsWith("--")) {
      positional.push(item);
      continue;
    }
    if (["--approve-host-adapter", "--compare-versions", "--rate-limit", "--reviewed-predecessors"].includes(item)) {
      values[item] = true;
      continue;
    }
    if (values[item]) throw new Error(`Repeated option: ${item}`);
    const value = argumentsList[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${item}`);
    values[item] = value;
    index += 1;
  }
  const allowed = new Set(["--state-dir", "--flow", "--profile", "--execution-profile", "--task", "--workspace", "--runtime", "--mode", "--receipt", "--approve-host-adapter", "--last", "--since", "--content-hash", "--compare-versions", "--node", "--reason", "--worktree-review", "--rate-limit", "--reviewed-predecessors", "--user-approval", "--reuse-from", "--reuse-nodes"]);
  const unexpected = Object.keys(values).find((key) => !allowed.has(key));
  if (unexpected) throw new Error(`Unsupported option: ${unexpected}`);
  return { positional, values };
}

async function service(stateDir) {
  let info;
  try {
    info = JSON.parse(await readFile(`${stateDir}/service.json`, "utf8"));
  } catch {
    throw new Error("flow-service is unavailable. Start it with: flow-server start");
  }
  return {
    endpoint: info.endpoint,
    token: (await readFile(`${stateDir}/service.token`, "utf8")).trim()
  };
}

async function request(client, path, { method = "GET", body, mutate = false, privateRead = false } = {}) {
  const headers = {};
  if (mutate || privateRead) headers["x-flow-local-token"] = client.token;
  if (mutate) {
    headers["x-flow-local-token"] = client.token;
    headers["idempotency-key"] = `flow-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}`;
  }
  if (body !== undefined) headers["content-type"] = "application/json";
  let response;
  try {
    response = await fetch(`${client.endpoint}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error("flow-service is unavailable. Start it with: flow-server start");
  }
  const payload = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(payload?.error?.message || `flow-service returned ${response.status}.`);
  return payload;
}

function requireOption(values, name) {
  if (!values[name]) throw new Error(`${name} is required.`);
  return values[name];
}

async function main() {
  const [command, ...argumentsList] = process.argv.slice(2);
  if (!commands.has(command)) throw new Error(usage());
  if (command === "help") return console.log(help());
  const { positional, values } = parse(argumentsList);
  const stateDir = values["--state-dir"] || resolveStateDir({ homeDir: homedir() });
  const client = await service(stateDir);

  if (command === "list") {
    const parameter = values["--flow"] ? `?flowId=${encodeURIComponent(values["--flow"])}` : "";
    return console.log(JSON.stringify(await request(client, `/v1/runs${parameter}`)));
  }
  if (command === "flows") {
    const parameter = values["--profile"] ? `?profileId=${encodeURIComponent(values["--profile"])}` : "";
    return console.log(JSON.stringify(await request(client, `/v1/flows${parameter}`)));
  }
  if (command === "inspect") {
    return console.log(JSON.stringify(await request(client, `/v1/runs/${requireOption({ id: positional[0] }, "id")}`)));
  }
  if (command === "retry-inspect") {
    const runId = requireOption({ runId: positional[0] }, "runId");
    const nodeId = requireOption({ nodeId: positional[1] ?? values["--node"] }, "nodeId");
    return console.log(JSON.stringify(await request(client, `/v1/runs/${encodeURIComponent(runId)}/retry?nodeId=${encodeURIComponent(nodeId)}`, { privateRead: true })));
  }
  if (command === "block") {
    const runId = requireOption({ runId: positional[0] }, "runId");
    const nodeId = requireOption({ nodeId: positional[1] ?? values["--node"] }, "nodeId");
    const body = { nodeId, reason: requireOption(values, "--reason"), ...(values["--rate-limit"] ? { reasonCode: "RATE_LIMIT" } : {}) };
    return console.log(JSON.stringify(await request(client, `/v1/runs/${encodeURIComponent(runId)}/block`, { method: "POST", body, mutate: true })));
  }
  if (command === "switch-runtime") {
    const runId = requireOption({ runId: positional[0] }, "runId");
    const nodeId = requireOption({ nodeId: positional[1] ?? values["--node"] }, "nodeId");
    const body = {
      nodeId,
      ...(values["--execution-profile"] ? { executionProfileId: values["--execution-profile"] } : {}),
      reason: requireOption(values, "--reason"),
      workspace: requireOption(values, "--workspace"),
      worktreeReview: requireOption(values, "--worktree-review"),
      reviewedPredecessors: Boolean(values["--reviewed-predecessors"])
    };
    return console.log(JSON.stringify(await request(client, `/v1/runs/${encodeURIComponent(runId)}/switch-runtime`, { method: "POST", body, mutate: true })));
  }
  if (command === "continue") {
    const runId = requireOption({ runId: positional[0] }, "runId");
    const body = {
      reason: requireOption(values, "--reason"),
      ...(values["--workspace"] ? { workspace: values["--workspace"] } : {}),
      ...(values["--worktree-review"] ? { worktreeReview: values["--worktree-review"] } : {}),
      ...(values["--reviewed-predecessors"] ? { reviewedPredecessors: true } : {}),
      ...(values["--user-approval"] !== undefined ? { userApproval: values["--user-approval"] } : {})
    };
    return console.log(JSON.stringify(await request(client, `/v1/runs/${encodeURIComponent(runId)}/continue`, { method: "POST", body, mutate: true })));
  }
  if (command === "run-script") {
    const runId = requireOption({ runId: positional[0] }, "runId");
    const nodeId = requireOption({ nodeId: positional[1] ?? values["--node"] }, "nodeId");
    const response = await postLong(`${client.endpoint}/v1/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/script`, {
      headers: { "content-type": "application/json", "x-flow-local-token": client.token, "idempotency-key": `flow-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}` }, body: {}
    }).catch(() => { throw new Error("flow-service did not answer. Inspect the run before retrying; the script may still be running."); });
    if (!response.ok) throw new Error(response.json?.error?.message || `flow-service returned ${response.status}.`);
    return console.log(JSON.stringify(response.json));
  }
  if (command === "next") {
    return console.log(JSON.stringify(await request(client, `/v1/runs/${requireOption({ id: positional[0] }, "id")}/next`, { method: "POST", body: {}, mutate: true })));
  }
  if (command === "lifecycle") {
    const runId = requireOption({ runId: positional[0] }, "runId");
    const action = requireOption({ action: positional[1] }, "action");
    if (!["pause", "resume", "stop", "fail"].includes(action)) throw new Error("action must be pause, resume, stop, or fail.");
    return console.log(JSON.stringify(await request(client, `/v1/runs/${encodeURIComponent(runId)}/lifecycle`, { method: "POST", body: { action }, mutate: true })));
  }
  if (command === "audit") {
    return console.log(JSON.stringify(await request(client, `/v1/runs/${requireOption({ id: positional[0] }, "id")}/audit`)));
  }
  if (command === "review") {
    const last = values["--last"] === undefined ? 20 : Number(values["--last"]);
    if (!Number.isInteger(last)) throw new Error("--last must be an integer.");
    const body = {
      flowId: requireOption({ flowId: positional[0] ?? values["--flow"] }, "flowId"),
      ...(values["--profile"] ? { profileId: values["--profile"] } : {}),
      last,
      ...(values["--since"] ? { since: values["--since"] } : {}),
      ...(values["--content-hash"] ? { contentHash: values["--content-hash"] } : {}),
      ...(values["--compare-versions"] ? { compareVersions: true } : {})
    };
    return console.log(JSON.stringify(await request(client, "/v1/reviews", { method: "POST", body, mutate: true })));
  }
  if (command === "select") {
    const body = {
      workspace: requireOption(values, "--workspace"),
      ...(values["--profile"] ? { profileId: values["--profile"] } : {}),
      ...(values["--flow"] ? { flowId: values["--flow"] } : {}),
      ...(values["--task"] ? { task: values["--task"] } : {})
    };
    return console.log(JSON.stringify(await request(client, "/v1/flow-selection", { method: "POST", body, mutate: true })));
  }
  if (command === "start") {
    const runtime = values["--runtime"];
    const mode = requireOption(values, "--mode");
    if (mode === "direct" && !values["--approve-host-adapter"]) {
      throw new Error("Direct mode requires --approve-host-adapter. No adapter is launched by this development build.");
    }
    const workspace = requireOption(values, "--workspace");
    const selection = await request(client, "/v1/flow-selection", { method: "POST", body: {
      workspace,
      ...(values["--profile"] ? { profileId: values["--profile"] } : {}),
      ...(values["--flow"] ? { flowId: values["--flow"] } : {}),
      ...(values["--task"] ? { task: values["--task"] } : {})
    }, mutate: true });
    if (selection.decision !== "ready") {
      console.log(JSON.stringify(selection));
      process.exitCode = 2;
      return;
    }
    const body = { flowId: selection.flowId, profileId: selection.profileId, workspace, ...(runtime ? { runtime } : {}), ...(values["--execution-profile"] ? { executionProfileId: values["--execution-profile"] } : {}), executionMode: mode, ...(values["--task"] ? { task: values["--task"] } : {}), ...(values["--reuse-from"] ? { reuseFromRunId: values["--reuse-from"] } : {}), ...(values["--reuse-nodes"] ? { reuseNodeIds: values["--reuse-nodes"].split(",") } : {}) };
    return console.log(JSON.stringify(await request(client, "/v1/runs", { method: "POST", body, mutate: true })));
  }
  const receiptPath = requireOption(values, "--receipt");
  const runId = requireOption({ id: positional[0] }, "id");
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  return console.log(JSON.stringify(await request(client, `/v1/runs/${runId}/checkpoint`, { method: "POST", body: { receipt }, mutate: true })));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
