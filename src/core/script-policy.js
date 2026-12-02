import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { FlowError } from "./errors.js";

const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const validArg = (value, max = 4096) => typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0");
export const validArgv0 = (value) => validArg(value, 256) && !value.includes("/") && !value.includes("\\");

function validAbsoluteDir(path) {
  return typeof path === "string" && path.length > 0 && path.length <= 4096 && isAbsolute(path) && !path.includes(":") && !path.includes("\0")
    && !path.split("/").some((part) => part === ".." || part === ".") && normalize(path) === (path.length > 1 ? path.replace(/\/+$/, "") : path);
}

const subcommandTools = new Set(["npm", "pnpm", "yarn", "git", "docker"]);

export function validScriptPolicy(policy) {
  if (!object(policy) || !Object.keys(policy).every((key) => ["path", "allow"].includes(key))) return false;
  const { path, allow } = policy;
  if (!Array.isArray(path) || path.length < 1 || path.length > 16 || new Set(path).size !== path.length || !path.every(validAbsoluteDir)) return false;
  if (!Array.isArray(allow) || allow.length < 1 || allow.length > 128) return false;
  const seen = new Set();
  for (const prefix of allow) {
    if (!Array.isArray(prefix) || prefix.length < 1 || prefix.length > 16 || !validArgv0(prefix[0]) || !prefix.slice(1).every((item) => validArg(item, 256))) return false;
    // Package managers, git and docker need an explicit subcommand: a bare ["git"] would allow every subcommand and option.
    if (subcommandTools.has(prefix[0].toLowerCase()) && (prefix.length < 2 || prefix[1].startsWith("-"))) return false;
    const key = JSON.stringify(prefix);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

// Fixed denylist: blocked even when the allowlist would match. Subcommands are matched in any position and case-insensitively,
// so global options (docker -H h run, npm --prefix d exec) cannot hide them. A broad allow prefix such as ["git"] weakens this; prefer exact prefixes.
const gitDeniedLong = ["config-env", "output", "upload-pack", "receive-pack", "exec", "exec-path", "open-files-in-pager", "ext-diff"];
const npmScriptRunners = ["run", "run-script", "test", "t", "tst", "start", "stop", "restart"];
function gitOptionDenied(item) {
  if (item === "-c" || item.startsWith("-O")) return true;
  if (!item.startsWith("--")) return false;
  const name = item.slice(2).split("=")[0];
  // git accepts any unique prefix of a long option, so --upl=sh is --upload-pack=sh.
  return gitDeniedLong.some((long) => (name.length >= 3 && long.startsWith(name)) || name.startsWith(long));
}
export function isScriptArgvDenied(argv) {
  const command = argv[0].toLowerCase();
  const rest = argv.slice(1).map((item) => item.toLowerCase());
  if (["npx", "bunx"].includes(command)) return true;
  if (["npm", "pnpm", "yarn"].includes(command)) {
    // "--" ends the package manager's own arguments only once a script-running subcommand precedes it; a leading "--" hides nothing.
    // The runner must be the first argument (the subcommand itself); an option value such as `--prefix test` cannot fake it.
    const separator = rest.indexOf("--");
    const own = separator !== -1 && npmScriptRunners.includes(rest[0]) ? rest.slice(0, separator) : rest;
    return own.some((item) => ["exec", "x", "init", "create", "dlx"].includes(item));
  }
  if (command === "docker") return rest.some((item) => ["run", "exec"].includes(item));
  if (command === "sysctl") return rest.some((item) => item === "-w" || item === "--write" || /^-[a-z]*w/.test(item) || item.includes("="));
  // Only the executable name is case-insensitive (APFS); git flags are case-sensitive (-C and -c differ).
  if (command === "git") return argv.slice(1).some(gitOptionDenied);
  return false;
}

export function assertScriptArgv(argv, policy) {
  const fail = (message) => { throw new FlowError("SCRIPT_COMMAND_DENIED", message); };
  if (!Array.isArray(argv) || argv.length < 1 || !argv.every((item) => validArg(item)) || !validArgv0(argv[0])) fail("Script argv must be a non-empty string array whose executable is a bare name.");
  if (!policy || !validScriptPolicy(policy)) fail("The source has no valid policy.scripts.");
  if (isScriptArgvDenied(argv)) fail(`Script command ${argv[0]} is blocked by the fixed denylist.`);
  const allowed = policy.allow.some((prefix) => prefix.length <= argv.length && prefix.every((item, index) => item === argv[index]));
  if (!allowed) fail(`Script command ${argv[0]} is not allowed by policy.scripts.allow.`);
}

// Resolves a bare executable name strictly inside policy.path (never cwd, never relative entries).
export async function resolveScriptExecutable(name, policy) {
  if (!validArgv0(name) || !policy?.path) throw new FlowError("SCRIPT_COMMAND_DENIED", "The executable cannot be resolved.");
  for (const directory of policy.path) {
    const candidate = join(directory, name);
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch { /* try the next policy.path entry */ }
  }
  throw new FlowError("SCRIPT_SPAWN_FAILED", `Executable ${name} was not found in policy.scripts.path.`);
}
