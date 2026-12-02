import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { redactText } from "../src/core/redaction.js";
import { ScriptRunner, killActiveScriptGroups } from "../src/service/script-runner.js";

async function sandbox(scripts = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "script-runner-")));
  const bin = join(root, "bin");
  const workspace = join(root, "workspace");
  await mkdir(bin); await mkdir(workspace);
  for (const [name, body] of Object.entries(scripts)) {
    await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(bin, name), 0o755);
  }
  const names = Object.keys(scripts);
  const policy = { path: [bin, "/usr/bin", "/bin"], allow: names.map((name) => [name]) };
  return { root, bin, workspace, policy, cleanup: () => rm(root, { recursive: true, force: true }) };
}
const script = (steps, extra = {}) => ({ timeoutSec: 20, steps: steps.map((argv, index) => ({ id: `s${index + 1}`, argv })), ...extra });
const exists = (path) => access(path).then(() => true, () => false);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; } };
const waitFor = async (path) => { for (let i = 0; i < 100; i += 1) { if (await exists(path)) return; await new Promise((resolve) => setTimeout(resolve, 50)); } throw new Error(`${path} never appeared`); };
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });

test("exit 0 passes and exit 3 fails with its exit code and failing step", async () => {
  const box = await sandbox({ ok: "echo fine", bad: "echo broke >&2; exit 3" });
  try {
    const runner = new ScriptRunner();
    const pass = await runner.run({ script: script([["ok"]]), workspace: box.workspace, policy: box.policy });
    assert.equal(pass.outcome, "completed");
    assert.equal(pass.output.status, "pass");
    assert.equal(pass.output.exitCode, 0);
    assert.equal(pass.output.steps[0].id, "s1");
    assert.ok(Number.isInteger(pass.output.steps[0].durationMs));
    assert.equal(pass.output.failureTail, undefined);
    const fail = await runner.run({ script: script([["bad"]]), workspace: box.workspace, policy: box.policy });
    assert.equal(fail.outcome, "completed");
    assert.equal(fail.output.status, "fail");
    assert.equal(fail.output.exitCode, 3);
    assert.equal(fail.output.failedStep, "s1");
    assert.match(fail.output.failureTail, /broke/);
  } finally { await box.cleanup(); }
});

test("a failing first step stops the sequence and the second step never runs", async () => {
  const box = await sandbox({ bad: "exit 2", marker: `touch "${"$"}PWD/second-ran"` });
  try {
    const result = await new ScriptRunner().run({ script: script([["bad"], ["marker"]]), workspace: box.workspace, policy: box.policy });
    assert.equal(result.output.failedStep, "s1");
    assert.equal(result.output.steps.length, 1);
    assert.equal(await exists(join(box.workspace, "second-ran")), false);
    const both = await new ScriptRunner().run({ script: script([["marker"], ["marker"]]), workspace: box.workspace, policy: box.policy });
    assert.equal(both.output.steps.length, 2);
  } finally { await box.cleanup(); }
});

test("missing executable and missing workspace are infrastructure failures", async () => {
  const box = await sandbox({ ok: "true" });
  try {
    const policy = { ...box.policy, allow: [["ok"], ["ghost"]] };
    const missing = await new ScriptRunner().run({ script: script([["ghost"]]), workspace: box.workspace, policy });
    assert.deepEqual([missing.outcome, missing.code], ["failed", "SCRIPT_SPAWN_FAILED"]);
    const nowhere = await new ScriptRunner().run({ script: script([["ok"]]), workspace: join(box.root, "gone"), policy });
    assert.deepEqual([nowhere.outcome, nowhere.code], ["failed", "SCRIPT_WORKSPACE_MISSING"]);
  } finally { await box.cleanup(); }
});

test("timeout kills the parent and its grandchild and reports SCRIPT_TIMEOUT", async () => {
  const box = await sandbox({ slow: `sleep 8 &\necho $! > "${"$"}PWD/grandchild.pid"\nwait` });
  try {
    const started = Date.now();
    const result = await new ScriptRunner({ killGraceMs: 200 }).run({ script: script([["slow"]], { timeoutSec: 1 }), workspace: box.workspace, policy: box.policy });
    assert.deepEqual([result.outcome, result.code], ["failed", "SCRIPT_TIMEOUT"]);
    assert.ok(Date.now() - started < 10_000);
    const pid = Number((await readFile(join(box.workspace, "grandchild.pid"), "utf8")).trim());
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(alive(pid), false);
  } finally { await box.cleanup(); }
});

test("a script that ignores SIGTERM is killed with SIGKILL after the grace period", async () => {
  const box = await sandbox({ stubborn: "trap '' TERM\nwhile true; do sleep 1; done" });
  try {
    const started = Date.now();
    const result = await new ScriptRunner({ killGraceMs: 300 }).run({ script: script([["stubborn"]], { timeoutSec: 1 }), workspace: box.workspace, policy: box.policy });
    assert.equal(result.code, "SCRIPT_TIMEOUT");
    assert.ok(Date.now() - started < 8_000);
  } finally { await box.cleanup(); }
});

test("a script killed by an external signal fails without being reported as a test failure", async () => {
  const box = await sandbox({ suicide: "kill -9 $$" });
  try {
    const result = await new ScriptRunner().run({ script: script([["suicide"]]), workspace: box.workspace, policy: box.policy });
    assert.equal(result.outcome, "failed");
    assert.equal(result.code, "SCRIPT_KILLED");
    assert.equal(result.output?.status, undefined);
  } finally { await box.cleanup(); }
});

test("10 MB of output does not accumulate: failureTail keeps at most 40 lines and 4 KiB", async () => {
  const box = await sandbox({ noisy: "yes 'line of noisy output with some padding to make it longer ããã' | head -c 10485760\nexit 1" });
  try {
    const result = await new ScriptRunner().run({ script: script([["noisy"]]), workspace: box.workspace, policy: box.policy });
    const tail = result.output.failureTail;
    assert.ok(tail.split("\n").length <= 40);
    assert.ok(Buffer.byteLength(tail) <= 4096);
    assert.ok(!tail.includes("�"), "no broken UTF-8");
    assert.match(tail, /noisy output/);
  } finally { await box.cleanup(); }
});

test("failureTail and redactText redact common secret shapes", async () => {
  const secrets = ["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "sk-abcdefghijklmnopqrstuvwxyz0123", "password=hunter2hunter2", "Bearer abcdefghijklmnop.qrstuv", "AKIAABCDEFGHIJKLMNOP", "npm_abcdefghijklmnopqrstuvwxyz0123456789", "glpat-abcdefghijklmnopqrstuv"];
  for (const secret of secrets) assert.equal(redactText(`x ${secret} y`).includes(secret.replace(/^password=/, "")), false, secret);
  const box = await sandbox({ leak: `printf '%s\\n' ${secrets.map((item) => `'${item}'`).join(" ")} >&2; exit 1` });
  try {
    const result = await new ScriptRunner().run({ script: script([["leak"]]), workspace: box.workspace, policy: box.policy });
    for (const secret of secrets) assert.equal(result.output.failureTail.includes(secret.replace(/^password=/, "")), false, secret);
    assert.match(result.output.failureTail, /\[REDACTED\]/);
  } finally { await box.cleanup(); }
});

test("argv metacharacters reach the program literally and are never interpreted by a shell", async () => {
  const box = await sandbox({ echoargs: `for a in "$@"; do printf '%s\\n' "$a"; done > "${"$"}PWD/args.txt"` });
  try {
    const argv = ["echoargs", "a;touch pwned", "$(id)", "`id`", "*", "~", "x && y", "$HOME"];
    const result = await new ScriptRunner().run({ script: script([argv]), workspace: box.workspace, policy: box.policy });
    assert.equal(result.output.status, "pass");
    assert.deepEqual((await readFile(join(box.workspace, "args.txt"), "utf8")).trimEnd().split("\n"), argv.slice(1));
    assert.equal(await exists(join(box.workspace, "pwned")), false);
  } finally { await box.cleanup(); }
});

test("commands outside the allowlist, with a path, or on the denylist are rejected before any spawn", async () => {
  const box = await sandbox({ ok: `touch "${"$"}PWD/ok-ran"` });
  const marker = join(box.workspace, "marker");
  try {
    const runner = new ScriptRunner();
    for (const argv of [["sh", "-c", `touch ${marker}`], ["node", "-e", `require('fs').writeFileSync('${marker}','')`], ["/bin/rm", "-rf", marker], [join(box.bin, "ok")], ["./ok"], ["../bin/ok"]]) {
      await assert.rejects(runner.run({ script: script([argv]), workspace: box.workspace, policy: box.policy }), { code: "SCRIPT_COMMAND_DENIED" }, JSON.stringify(argv));
    }
    for (const argv of [["/bin/rm", "-rf", marker], [join(box.bin, "ok")], ["./ok"], ["../bin/ok"]]) {
      await assert.rejects(runner.run({ script: script([argv]), workspace: box.workspace, policy: box.policy }), { code: "SCRIPT_COMMAND_DENIED", message: /bare name/ }, JSON.stringify(argv));
    }
    await assert.rejects(runner.run({ script: script([["sh", "-c", "true"]]), workspace: box.workspace, policy: box.policy }), { code: "SCRIPT_COMMAND_DENIED", message: /not allowed by policy\.scripts\.allow/ });
    assert.equal(await exists(marker), false);
    const denyPolicy = { ...box.policy, allow: [["git", "status"], ["docker", "ps"], ["npm", "run"], ["npx"], ["sysctl"]] };
    for (const argv of [["git", "status", "-c", "core.x=1"], ["docker", "ps", "run"], ["npm", "run", "exec"], ["npx", "x"], ["sysctl", "-w", "a=1"]]) {
      await assert.rejects(runner.run({ script: script([argv]), workspace: box.workspace, policy: denyPolicy }), { code: "SCRIPT_COMMAND_DENIED", message: /denylist/ }, JSON.stringify(argv));
    }
    await assert.rejects(runner.run({ script: script([["ok"], ["sh", "-c", "true"]]), workspace: box.workspace, policy: box.policy }), { code: "SCRIPT_COMMAND_DENIED" });
    assert.equal(await exists(join(box.workspace, "ok-ran")), false, "step 1 must not run when step 2 is denied");
    await assert.rejects(runner.run({ script: script([["ok"]]), workspace: box.workspace, policy: undefined }), { code: "SCRIPT_COMMAND_DENIED" });
  } finally { await box.cleanup(); }
});

test("the child gets a minimal environment: no inherited secrets, CI=1 and GIT_TERMINAL_PROMPT=0", async () => {
  const box = await sandbox({ dumpenv: `env > "${"$"}PWD/env.txt"` });
  process.env.FLOW_TEST_LEAK = "leak-me-value";
  try {
    await new ScriptRunner().run({ script: script([["dumpenv"]]), workspace: box.workspace, policy: box.policy });
    const lines = (await readFile(join(box.workspace, "env.txt"), "utf8")).split("\n");
    assert.ok(!lines.some((line) => line.includes("leak-me-value")));
    assert.ok(lines.includes("CI=1"));
    assert.ok(lines.includes("GIT_TERMINAL_PROMPT=0"));
    assert.ok(lines.includes(`PATH=${box.policy.path.join(":")}`));
    assert.ok(lines.some((line) => line.startsWith("HOME=")));
    assert.ok(lines.some((line) => line.startsWith("LANG=")));
  } finally { delete process.env.FLOW_TEST_LEAK; await box.cleanup(); }
});

test("PATH comes from the policy: a shadowing binary in the workspace never runs", async () => {
  const box = await sandbox({ tool: `echo real > "${"$"}PWD/who.txt"` });
  try {
    await writeFile(join(box.workspace, "tool"), `#!/bin/sh\ntouch "${join(box.workspace, "shadow-ran")}"\n`);
    await chmod(join(box.workspace, "tool"), 0o755);
    const result = await new ScriptRunner().run({ script: script([["tool"]]), workspace: box.workspace, policy: box.policy });
    assert.equal(result.output.status, "pass");
    assert.equal(await exists(join(box.workspace, "shadow-ran")), false);
    assert.equal((await readFile(join(box.workspace, "who.txt"), "utf8")).trim(), "real");
  } finally { await box.cleanup(); }
});

test("the working directory is the real path of the run workspace", async () => {
  const box = await sandbox({ where: `pwd -P > "${"$"}PWD/cwd.txt"` });
  try {
    const link = join(box.root, "link");
    await (await import("node:fs/promises")).symlink(box.workspace, link);
    await new ScriptRunner().run({ script: script([["where"]]), workspace: link, policy: box.policy });
    assert.equal((await readFile(join(box.workspace, "cwd.txt"), "utf8")).trim(), box.workspace);
  } finally { await box.cleanup(); }
});

test("captures hash HEAD, tracked diff and untracked files without touching the worktree", async () => {
  const box = await sandbox({ ok: "true" });
  try {
    git(box.workspace, "init", "-q");
    await writeFile(join(box.workspace, "a.txt"), "one\n");
    git(box.workspace, "add", "a.txt");
    git(box.workspace, "commit", "-qm", "init");
    const head = git(box.workspace, "rev-parse", "HEAD").trim();
    const run = () => new ScriptRunner().run({ script: script([["ok"]], { capture: ["head", "diffHash", "untrackedHash"] }), workspace: box.workspace, policy: box.policy });
    const clean = await run();
    assert.equal(clean.output.captures.head, head);
    assert.match(clean.output.captures.diffHash, /^[a-f0-9]{64}$/);
    assert.match(clean.output.captures.untrackedHash, /^[a-f0-9]{64}$/);
    assert.equal(git(box.workspace, "status", "--porcelain=v1"), "");
    const again = await run();
    assert.deepEqual(again.output.captures, clean.output.captures);
    await writeFile(join(box.workspace, "a.txt"), "two\n");
    await writeFile(join(box.workspace, "new.txt"), "new\n");
    const dirtyStatus = git(box.workspace, "status", "--porcelain=v1");
    const indexBefore = await readFile(join(box.workspace, ".git", "index"));
    const dirty = await run();
    assert.notEqual(dirty.output.captures.diffHash, clean.output.captures.diffHash);
    assert.notEqual(dirty.output.captures.untrackedHash, clean.output.captures.untrackedHash);
    assert.equal(dirty.output.captures.head, head);
    assert.equal(git(box.workspace, "status", "--porcelain=v1"), dirtyStatus);
    assert.deepEqual(await readFile(join(box.workspace, ".git", "index")), indexBefore);
    assert.equal(await readFile(join(box.workspace, "a.txt"), "utf8"), "two\n");
  } finally { await box.cleanup(); }
});

test("captures are null with a reason outside a Git repository", async () => {
  const box = await sandbox({ ok: "true" });
  try {
    const result = await new ScriptRunner().run({ script: script([["ok"]], { capture: ["head", "diffHash", "untrackedHash"] }), workspace: box.workspace, policy: box.policy });
    assert.deepEqual(result.output.captures, { head: null, diffHash: null, untrackedHash: null });
    for (const kind of ["head", "diffHash", "untrackedHash"]) assert.equal(typeof result.output.captureReasons[kind], "string");
  } finally { await box.cleanup(); }
});

test("only one script runs at a time: a concurrent call gets SCRIPT_BUSY immediately", async () => {
  const box = await sandbox({ slow: "sleep 2", quick: "true" });
  try {
    const first = new ScriptRunner().run({ script: script([["slow"]]), workspace: box.workspace, policy: box.policy });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const started = Date.now();
    await assert.rejects(new ScriptRunner().run({ script: script([["quick"]]), workspace: box.workspace, policy: box.policy }), { code: "SCRIPT_BUSY" });
    assert.ok(Date.now() - started < 500);
    assert.equal((await first).output.status, "pass");
    assert.equal((await new ScriptRunner().run({ script: script([["quick"]]), workspace: box.workspace, policy: box.policy })).output.status, "pass");
  } finally { await box.cleanup(); }
});

test("git captures ignore stderr: a git that warns on stderr still yields clean head and hashes", async () => {
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const box = await sandbox({ git: `echo "warning: noisy stderr" >&2\nexec ${realGit} "$@"`, ok: "true" });
  try {
    git(box.workspace, "init", "-q");
    await writeFile(join(box.workspace, "a.txt"), "one\n");
    git(box.workspace, "add", "a.txt");
    git(box.workspace, "commit", "-qm", "init");
    const head = git(box.workspace, "rev-parse", "HEAD").trim();
    const policy = { ...box.policy, allow: [["ok"]] }; // git itself is used internally for captures and is not in the allowlist
    const result = await new ScriptRunner().run({ script: script([["ok"]], { capture: ["head", "diffHash", "untrackedHash"] }), workspace: box.workspace, policy });
    assert.equal(result.output.captures.head, head);
    assert.match(result.output.captures.diffHash, /^[a-f0-9]{64}$/);
    assert.match(result.output.captures.untrackedHash, /^[a-f0-9]{64}$/);
    const empty = createHash("sha256").digest("hex");
    assert.equal(result.output.captures.diffHash, empty, "stderr noise must not enter the diff hash");
  } finally { await box.cleanup(); }
});

test("a grandchild left behind by a script that exits normally is killed with its process group", async () => {
  const box = await sandbox({ leaver: `sleep 30 &\necho $! > "${"$"}PWD/left.pid"\nexit 0` });
  try {
    const result = await new ScriptRunner().run({ script: script([["leaver"]]), workspace: box.workspace, policy: box.policy });
    assert.equal(result.output.status, "pass");
    const pid = Number((await readFile(join(box.workspace, "left.pid"), "utf8")).trim());
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(alive(pid), false);
  } finally { await box.cleanup(); }
});

test("killActiveScriptGroups (daemon shutdown) terminates running scripts and their children", async () => {
  const box = await sandbox({ longrun: `sleep 30 &\necho $! > "${"$"}PWD/long.pid"\nwait` });
  try {
    const running = new ScriptRunner({ killGraceMs: 200 }).run({ script: script([["longrun"]], { timeoutSec: 60 }), workspace: box.workspace, policy: box.policy });
    await waitFor(join(box.workspace, "long.pid"));
    assert.equal(killActiveScriptGroups({ graceMs: 200 }), 1);
    const result = await running;
    assert.deepEqual([result.outcome, result.code], ["failed", "SCRIPT_KILLED"]);
    const pid = Number((await readFile(join(box.workspace, "long.pid"), "utf8")).trim());
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(alive(pid), false);
    assert.equal(killActiveScriptGroups(), 0);
  } finally { await box.cleanup(); }
});

test("redaction covers auth tokens in key/value pairs and PEM bodies whose BEGIN line was cut", () => {
  const line = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKjAbCdEfGh";
  const cases = ["//registry.npmjs.org/:_authToken=abcdef123456", "authToken=abc123def", "token: abc123def456", "TOKEN=abc123def456", "refresh_token=abc123def456"];
  for (const text of cases) assert.equal(/abc123|abcdef123456/.test(redactText(`pre ${text} post`)), false, text);
  const cut = `${line}\n${line}\n${line}\n-----END PRIVATE KEY-----`;
  assert.equal(redactText(`log\n${cut}\nafter`).includes(line.slice(0, 40)), false);
  assert.equal(redactText(`log\n${line}\n${line}\n${line}\nafter`).includes(line.slice(0, 40)), false);
  const hashes = Array.from({ length: 4 }, () => "a".repeat(40)).join("\n");
  assert.equal(redactText(hashes), hashes);
  assert.equal(redactText("plain build output: 12 passed"), "plain build output: 12 passed");
});

test("ServiceHost.stop terminates running scripts before waiting for the HTTP server", async () => {
  const { ServiceHost } = await import("../src/service/service-host.js");
  const box = await sandbox({ longrun: `echo up > "${"$"}PWD/up"\nsleep 30` });
  const files = { readFile: async () => { const error = new Error("none"); error.code = "ENOENT"; throw error; }, rename: async () => {}, rm: async () => {}, writeFile: async () => {} };
  const fakeServer = { once() {}, off() {}, listen(_port, _host, done) { done(); }, close(done) { setTimeout(done, 20); } };
  const host = new ServiceHost({ stateDir: box.root, port: 4999, fs: files,
    createLock: () => ({ acquire: async () => ({ instanceId: "i" }), release: async () => {}, owner: { instanceId: "i" } }),
    createToken: () => ({ loadOrCreate: async () => "t" }), createFlowSourceService: () => ({ initialize: async () => {}, resolve: async () => ({}) }),
    createServer: () => fakeServer });
  try {
    await host.start();
    const running = new ScriptRunner({ killGraceMs: 200 }).run({ script: script([["longrun"]], { timeoutSec: 60 }), workspace: box.workspace, policy: box.policy });
    await waitFor(join(box.workspace, "up"));
    await host.stop();
    const result = await running;
    assert.equal(result.code, "SCRIPT_KILLED");
  } finally { await box.cleanup(); }
});

test("redactText stays linear on adversarial input (no ReDoS)", () => {
  const MB = 1024 * 1024;
  const inputs = {
    "1 MB of A on one line": "A".repeat(MB),
    "1 MB of a with no breaks": "a".repeat(MB),
    "1 MB in 76-char base64 lines": `${"A".repeat(76)}\n`.repeat(Math.floor(MB / 77)),
    "1 MB in 77-char lines": `${"A".repeat(77)}\n`.repeat(Math.floor(MB / 78)),
    "1 MB of token-like words": "token_".repeat(Math.floor(MB / 6)),
    "1 MB of BEGIN markers without END": `-----BEGIN ${"PRIVATE"} KEY-----`.repeat(Math.floor(MB / 27)),
    "1 MB of spaces after a key": `password${" ".repeat(MB)}`
  };
  for (const [name, text] of Object.entries(inputs)) {
    const started = Date.now();
    redactText(text);
    assert.ok(Date.now() - started < 500, `${name} took ${Date.now() - started} ms`);
  }
});
