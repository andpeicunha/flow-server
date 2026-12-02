import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { FlowError } from "../core/errors.js";
import { redactText } from "../core/redaction.js";
import { assertScriptArgv, resolveScriptExecutable } from "../core/script-policy.js";

const WINDOW_BYTES = 16 * 1024;
const TAIL_LINES = 40;
const TAIL_BYTES = 4096;
const MAX_GIT_STDOUT = 16 * 1024 * 1024;

// One script at a time for the whole process; a second concurrent call is refused immediately (no queue).
let busy = false;

// Process groups of the scripts that are running now, so a daemon shutdown can take them down with it.
const activeGroups = new Set();

export function killActiveScriptGroups({ graceMs = 5000 } = {}) {
  const groups = [...activeGroups];
  for (const pid of groups) killGroup(pid, "SIGTERM");
  if (groups.length) setTimeout(() => { for (const pid of groups) if (activeGroups.has(pid)) killGroup(pid, "SIGKILL"); }, graceMs).unref();
  return groups.length;
}

const continuation = (byte) => (byte & 0xc0) === 0x80;

function trimLeadingPartial(buffer) {
  let start = 0;
  while (start < buffer.length && start < 4 && continuation(buffer[start])) start += 1;
  return buffer.subarray(start);
}

export function buildFailureTail(window, truncated) {
  let text = trimLeadingPartial(window).toString("utf8");
  if (truncated) text = text.slice(text.indexOf("\n") + 1); // the first line of a cut window is partial
  text = redactText(text).replace(/\r/g, "").replace(/\n+$/, "");
  let tail = text.split("\n").slice(-TAIL_LINES).join("\n");
  let bytes = Buffer.from(tail, "utf8");
  if (bytes.length > TAIL_BYTES) {
    bytes = trimLeadingPartial(bytes.subarray(bytes.length - TAIL_BYTES));
    tail = bytes.toString("utf8");
  }
  return tail;
}

function childEnvironment(policy) {
  return { PATH: policy.path.join(":"), HOME: homedir(), LANG: "C.UTF-8", CI: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}

function killGroup(pid, signal) {
  try { process.kill(-pid, signal); } catch { /* group already gone */ }
}

// Runs one process (no shell) in its own process group. Output is streamed into a bounded window, never accumulated.
function runProcess({ executable, args, cwd, env, timeoutMs, killGraceMs, onData, onStdout, onStderr, stdout }) {
  return new Promise((resolve) => {
    let child;
    let timedOut = false;
    let settled = false;
    const timers = [];
    const finish = (result) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      if (child?.pid) activeGroups.delete(child.pid);
      resolve(result);
    };
    try {
      child = spawn(executable, args, { cwd, env, detached: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      return finish({ spawnError: error });
    }
    if (child.pid) activeGroups.add(child.pid);
    child.on("error", (error) => finish({ spawnError: error }));
    child.stdout.on("data", stdout ? (chunk) => stdout.write(chunk) : onStdout ?? onData ?? (() => {}));
    child.stderr.on("data", onStderr ?? onData ?? (() => {}));
    if (timeoutMs) {
      timers.push(setTimeout(() => {
        timedOut = true;
        killGroup(child.pid, "SIGTERM");
        timers.push(setTimeout(() => killGroup(child.pid, "SIGKILL"), killGraceMs));
      }, timeoutMs));
    }
    child.on("exit", (code, signal) => {
      killGroup(child.pid, "SIGKILL"); // reap anything the script left in its process group
      const done = () => { child.stdout.destroy(); child.stderr.destroy(); finish({ code, signal, timedOut }); };
      let closed = false;
      child.on("close", () => { closed = true; done(); });
      timers.push(setTimeout(() => { if (!closed) done(); }, 300));
    });
  });
}

async function git(context, args, extra = {}) {
  const executable = await resolveScriptExecutable("git", context.policy);
  const chunks = [];
  let size = 0;
  let overflow = false;
  const hash = extra.hash ? createHash("sha256") : undefined;
  const result = await runProcess({
    executable, args: ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], cwd: context.cwd, env: childEnvironment(context.policy),
    timeoutMs: 60_000, killGraceMs: context.killGraceMs,
    // Only stdout is captured (stderr is discarded so warnings cannot contaminate hashes or parsed output), bounded by MAX_GIT_STDOUT.
    onStdout: (chunk) => { size += chunk.length; if (size > MAX_GIT_STDOUT) overflow = true; else chunks.push(chunk); },
    onStderr: () => {},
    stdout: hash ? { write: (chunk) => hash.update(chunk) } : undefined
  });
  if (result.spawnError || result.code !== 0 || overflow) return { ok: false };
  return { ok: true, hash: hash?.digest("hex"), stdout: Buffer.concat(chunks) };
}

async function untrackedHash(context) {
  const listed = await git(context, ["ls-files", "-o", "--exclude-standard", "-z"], {});
  if (!listed.ok) return { value: null, reason: "git ls-files failed" };
  const names = listed.stdout.toString("utf8").split("\0").filter(Boolean).sort();
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(`${name}\0`);
    const path = join(context.cwd, name);
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) hash.update(`link:${await readlink(path)}`);
      else if (info.isFile()) await new Promise((resolve, reject) => createReadStream(path).on("data", (chunk) => hash.update(chunk)).on("end", resolve).on("error", reject));
      else hash.update("special");
    } catch { hash.update("unreadable"); }
    hash.update("\0");
  }
  return { value: hash.digest("hex") };
}

async function captureAll(kinds, context) {
  const captures = {};
  const reasons = {};
  let inside = false;
  try { inside = (await git(context, ["rev-parse", "--is-inside-work-tree"])).stdout?.toString().trim() === "true"; } catch { inside = false; }
  for (const kind of kinds) {
    let outcome = { value: null, reason: "not a Git repository" };
    try {
      if (inside) {
        if (kind === "head") {
          const result = await git(context, ["rev-parse", "HEAD"]);
          outcome = result.ok ? { value: result.stdout.toString().trim() } : { value: null, reason: "git rev-parse HEAD failed" };
        } else if (kind === "diffHash") {
          const result = await git(context, ["diff", "--no-ext-diff", "--no-textconv", "--binary"], { hash: true });
          outcome = result.ok ? { value: result.hash } : { value: null, reason: "git diff failed" };
        } else outcome = await untrackedHash(context);
      }
    } catch (error) { outcome = { value: null, reason: error?.code === "SCRIPT_SPAWN_FAILED" ? "git not found in policy.scripts.path" : "capture failed" }; }
    captures[kind] = outcome.value;
    if (outcome.value === null) reasons[kind] = outcome.reason;
  }
  return { captures, reasons };
}

export class ScriptRunner {
  constructor({ killGraceMs = 5000 } = {}) {
    this.killGraceMs = killGraceMs;
  }

  /**
   * Returns { outcome: "completed", output, durationMs } when every step ran to a clean exit or a non-zero exit,
   * or { outcome: "failed", code, message, output, durationMs } for timeouts and infrastructure problems.
   * Policy violations and a busy runner throw before anything is spawned.
   */
  async run({ script, workspace, policy }) {
    for (const step of script.steps) assertScriptArgv(step.argv, policy);
    if (busy) throw new FlowError("SCRIPT_BUSY", "Another script node is running. Try again when it finishes.");
    busy = true;
    try { return await this.execute({ script, workspace, policy }); }
    finally { busy = false; }
  }

  async execute({ script, workspace, policy }) {
    const started = Date.now();
    let cwd;
    try {
      cwd = await realpath(workspace);
      if (!(await stat(cwd)).isDirectory()) throw new Error("not a directory");
    } catch {
      return { outcome: "failed", code: "SCRIPT_WORKSPACE_MISSING", message: "The run workspace does not exist or is not a directory.", output: { steps: [] }, durationMs: Date.now() - started };
    }
    const context = { cwd, policy, killGraceMs: this.killGraceMs };
    const env = childEnvironment(policy);
    const steps = [];
    let window = Buffer.alloc(0);
    let truncated = false;
    const onData = (chunk) => {
      window = Buffer.concat([window, chunk]);
      if (window.length > WINDOW_BYTES) { window = window.subarray(window.length - WINDOW_BYTES); truncated = true; }
    };
    const infra = async (code, message, stepId) => ({
      outcome: "failed", code, message, durationMs: Date.now() - started,
      output: { steps, failedStep: stepId, ...(window.length ? { failureTail: buildFailureTail(window, truncated) } : {}) }
    });
    let failed;
    for (const step of script.steps) {
      let executable;
      try { executable = await resolveScriptExecutable(step.argv[0], policy); }
      catch { return infra("SCRIPT_SPAWN_FAILED", `Executable ${step.argv[0]} was not found in policy.scripts.path.`, step.id); }
      const stepStarted = Date.now();
      const result = await runProcess({ executable, args: step.argv.slice(1), cwd, env, timeoutMs: script.timeoutSec * 1000, killGraceMs: this.killGraceMs, onData });
      if (result.spawnError) return infra("SCRIPT_SPAWN_FAILED", `Step ${step.id} could not be started (${result.spawnError.code ?? "error"}).`, step.id);
      const durationMs = Date.now() - stepStarted;
      if (result.timedOut) { steps.push({ id: step.id, exitCode: null, durationMs }); return infra("SCRIPT_TIMEOUT", `Step ${step.id} exceeded ${script.timeoutSec}s.`, step.id); }
      if (result.signal) { steps.push({ id: step.id, exitCode: null, durationMs }); return infra("SCRIPT_KILLED", `Step ${step.id} was terminated by ${result.signal}.`, step.id); }
      steps.push({ id: step.id, exitCode: result.code, durationMs });
      if (result.code !== 0) { failed = { step: step.id, exitCode: result.code }; break; }
    }
    const output = failed
      ? { status: "fail", exitCode: failed.exitCode, failedStep: failed.step, steps }
      : { status: "pass", exitCode: 0, steps };
    if (script.capture?.length) {
      const { captures, reasons } = await captureAll(script.capture, context);
      output.captures = captures;
      if (Object.keys(reasons).length) output.captureReasons = reasons;
    }
    if (failed && window.length) output.failureTail = buildFailureTail(window, truncated);
    return { outcome: "completed", output, durationMs: Date.now() - started };
  }
}
