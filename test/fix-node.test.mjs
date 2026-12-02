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
