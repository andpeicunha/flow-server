import assert from "node:assert/strict";
import test from "node:test";
import { parseFlowDocument, validateFlowDocument } from "../src/core/flow-document.js";
import { validateFlowSourceConfig } from "../src/core/flow-source-config.js";
import { validToolPolicy, validateFlowScriptPolicy } from "../src/core/flow-tool-policy.js";
import { assertScriptArgv, validScriptPolicy } from "../src/core/script-policy.js";

const script = { timeoutSec: 30, steps: [{ id: "unit", argv: ["npm", "run", "test"] }], capture: ["head"] };
const flowWith = (node, schemaVersion = "v2") => ({ schemaVersion, id: "script-flow", nodes: [{ id: "check", ...node }] });
const policy = { path: ["/usr/bin", "/bin"], allow: [["npm", "run", "test"], ["git", "rev-parse"], ["git"], ["npm"], ["docker"], ["sysctl"]] };

test("script nodes are v2-only and accept the documented shape", () => {
  const parsed = validateFlowDocument(flowWith({ script }));
  assert.deepEqual(parsed.nodes[0].script, script);
  assert.throws(() => validateFlowDocument(flowWith({ script }, "v1")), { code: "INVALID_FLOW_DOCUMENT" });
  const yaml = "schemaVersion: v2\nid: s\nnodes:\n  - id: a\n    script:\n      timeoutSec: 5\n      steps:\n        - id: one\n          argv: [npm, run, test]\n";
  assert.equal(parseFlowDocument(yaml).nodes[0].script.steps[0].argv[2], "test");
});

test("script nodes reject mixed agent fields, timeout and malformed scripts", () => {
  for (const extra of [{ agent: "a" }, { prompt: "p" }, { model: "m" }, { timeout: 5 }, { executor: "codex" }, { skills: ["x"] }, { mcps: ["x"] }, { input: "x" }]) {
    assert.throws(() => validateFlowDocument(flowWith({ script, ...extra })), { code: "INVALID_FLOW_DOCUMENT" }, JSON.stringify(extra));
  }
  const bad = [
    { ...script, timeoutSec: 0 }, { ...script, timeoutSec: 1.5 }, { ...script, timeoutSec: 99999 }, { steps: script.steps },
    { ...script, steps: [] }, { ...script, steps: [{ id: "a", argv: [] }] }, { ...script, steps: [{ id: "a", argv: ["x", 1] }] },
    { ...script, steps: [{ id: "a", argv: ["./run.sh"] }] }, { ...script, steps: [{ id: "a", argv: ["/bin/rm"] }] },
    { ...script, steps: [{ id: "a", argv: ["x"] }, { id: "a", argv: ["y"] }] }, { ...script, steps: [{ id: "A!", argv: ["x"] }] },
    { ...script, steps: [{ id: "a", argv: ["x"], shell: "sh" }] }, { ...script, capture: ["nope"] }, { ...script, capture: ["head", "head"] },
    { ...script, extra: true }, "npm test"
  ];
  for (const value of bad) assert.throws(() => validateFlowDocument(flowWith({ script: value })), { code: "INVALID_FLOW_DOCUMENT" }, JSON.stringify(value));
});

test("policy.scripts is validated: absolute unique PATH entries and prefix allowlist", () => {
  assert.equal(validToolPolicy({ scripts: policy }), true);
  assert.equal(validScriptPolicy(policy), true);
  for (const bad of [
    { path: ["."], allow: [["npm"]] }, { path: ["bin"], allow: [["npm"]] }, { path: ["/bin", "/bin"], allow: [["npm"]] }, { path: [], allow: [["npm"]] },
    { path: ["/a/../b"], allow: [["npm"]] }, { path: ["/bin:/usr/bin"], allow: [["npm"]] },
    { path: ["/bin"], allow: [] }, { path: ["/bin"], allow: [[]] }, { path: ["/bin"], allow: [["./x"]] }, { path: ["/bin"], allow: [["/bin/ls"]] },
    { path: ["/bin"], allow: [["npm"], ["npm"]] }, { path: ["/bin"], allow: ["npm"] }, { path: ["/bin"] }, { allow: [["npm"]] }, { path: ["/bin"], allow: [["npm"]], extra: 1 }
  ]) assert.equal(validToolPolicy({ scripts: bad }), false, JSON.stringify(bad));
  const config = { schemaVersion: "v1", sources: [{ id: "gitsrc", mode: "git", path: "/flows", sync: { pull: "confirm", push: "manual" }, policy: { scripts: policy } }] };
  assert.deepEqual(validateFlowSourceConfig(config).sources[0].policy.scripts, policy);
  config.sources[0].policy.scripts = { path: ["rel"], allow: [["x"]] };
  assert.throws(() => validateFlowSourceConfig(config), { code: "INVALID_FLOW_SOURCE_CONFIG" });
});

test("argv allowlist matches exact prefixes and keeps a fixed denylist", () => {
  assertScriptArgv(["npm", "run", "test"], policy);
  assertScriptArgv(["npm", "run", "test", "--", "-t", "x"], policy);
  assertScriptArgv(["git", "rev-parse", "HEAD"], { ...policy, allow: [["git", "rev-parse"]] });
  const strict = { ...policy, allow: [["npm", "run", "test"], ["git", "rev-parse"]] };
  for (const argv of [["sh", "-c", "id"], ["node", "x.js"], ["/bin/rm", "-rf", "x"], ["./npm", "run", "test"], ["npm", "run", "build"], ["npm"], []]) {
    assert.throws(() => assertScriptArgv(argv, strict), { code: "SCRIPT_COMMAND_DENIED" }, JSON.stringify(argv));
  }
  for (const argv of [["git", "-c", "core.pager=x", "rev-parse"], ["git", "--config-env=a=B", "rev-parse"], ["docker", "run", "x"], ["docker", "exec", "c", "id"],
    ["sysctl", "-w", "a=1"], ["npm", "exec", "x"], ["npm", "x", "y"], ["npx", "x"]]) {
    assert.throws(() => assertScriptArgv(argv, policy), { code: "SCRIPT_COMMAND_DENIED" }, JSON.stringify(argv));
  }
});

test("a flow with script nodes needs policy.scripts on its source and every argv must pass it", () => {
  const flow = validateFlowDocument(flowWith({ script }));
  assert.throws(() => validateFlowScriptPolicy({ id: "src" }, flow), { code: "FLOW_SCRIPT_POLICY_REQUIRED" });
  assert.throws(() => validateFlowScriptPolicy({ id: "src", policy: { skills: ["a"] } }, flow), { code: "FLOW_SCRIPT_POLICY_REQUIRED" });
  assert.doesNotThrow(() => validateFlowScriptPolicy({ id: "src", policy: { scripts: policy } }, flow));
  assert.throws(() => validateFlowScriptPolicy({ id: "src", policy: { scripts: { ...policy, allow: [["git", "rev-parse"]] } } }, flow), { code: "SCRIPT_COMMAND_DENIED" });
  assert.doesNotThrow(() => validateFlowScriptPolicy({ id: "src" }, validateFlowDocument({ schemaVersion: "v2", id: "plain", nodes: [{ id: "a" }] })));
});
