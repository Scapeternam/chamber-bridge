import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeCore } from "../core/bridge.ts";
import { BridgeError } from "../core/errors.ts";
import type { TaskRecord } from "../core/types.ts";

/**
 * Launches a headless `agy -p` run on a shared task, in the background, from OpenChamber.
 * The detached runner (dispatch-runner.ts) reports back through chamber-bridge itself:
 * a handover/blocker message to the dispatcher (which wakes OpenChamber) and a task note.
 */

export const DISPATCH_MODES = ["accept-edits", "plan"] as const;
export type DispatchMode = (typeof DISPATCH_MODES)[number];

export const DISPATCH_WORKTREES = ["new", "current"] as const;
export type DispatchWorktree = (typeof DISPATCH_WORKTREES)[number];

export interface DispatchJob {
  jobId: string;
  taskId: string;
  dispatcherAgentId: string;
  worktreePath: string;
  branch: string | null;
  agyBin: string;
  args: string[];
  /** Hard kill deadline for the agy process (agy's own --print-timeout fires first). */
  killAfterMs: number;
  dbPath: string;
  jobPath: string;
  resultPath: string;
  logPath: string;
}

export interface StartDispatchInput {
  cwd: string;
  taskId: string;
  dispatcherAgentId: string;
  dbPath: string;
  instructions?: string;
  worktree?: DispatchWorktree;
  mode?: DispatchMode;
  model?: string;
  allowCommands?: string[];
  timeoutMinutes?: number;
  agyBin?: string;
}

const RUNNER_PATH = fileURLToPath(new URL("./dispatch-runner.ts", import.meta.url));

export function resolveAgyBin(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CHAMBER_BRIDGE_AGY_BIN?.trim();
  if (configured) return configured;
  // MCP servers often start without ~/.local/bin on PATH.
  const local = join(homedir(), ".local", "bin", "agy");
  return existsSync(local) ? local : "agy";
}

/** chamber-bridge tools a dispatched agy needs; dispatch_agy itself is left out (no recursive dispatch). */
export const AGY_BRIDGE_TOOLS = [
  "register_agent",
  "list_agents",
  "check_locks",
  "claim_scope",
  "release_scope",
  "post_message",
  "read_inbox",
  "ack_message",
  "task_list",
  "task_claim",
  "task_update",
] as const;

/** agy names plugin MCP servers `<plugin>_<server>`; override if chamber-bridge is installed differently. */
export function agyBridgeServerName(env: NodeJS.ProcessEnv = process.env): string {
  return env.CHAMBER_BRIDGE_AGY_MCP_SERVER?.trim() || "chamber-bridge_chamber-bridge";
}

export function buildAgyArgs(input: {
  prompt: string;
  mode: DispatchMode;
  timeoutMinutes: number;
  model?: string;
  allowCommands?: string[];
  mcpServerName?: string;
}): string[] {
  const args = [
    "-p",
    input.prompt,
    "--output-format",
    "json",
    "--mode",
    input.mode,
    "--print-timeout",
    `${input.timeoutMinutes}m`,
  ];
  if (input.model?.trim()) args.push("--model", input.model.trim());
  // Headless agy auto-denies any tool needing permission (shell, MCP). --settings replaces the
  // user's permissions.allow instead of merging, so the bridge tools are always listed here.
  const server = input.mcpServerName ?? agyBridgeServerName();
  const commands = (input.allowCommands ?? []).map((c) => c.trim()).filter(Boolean);
  const allow = [...AGY_BRIDGE_TOOLS.map((t) => `mcp(${server}/${t})`), ...commands.map((c) => `command(${c})`)];
  args.push("--settings", JSON.stringify({ permissions: { allow } }));
  return args;
}

export function buildDispatchPrompt(task: TaskRecord, worktreePath: string, branch: string | null, instructions?: string): string {
  const lines = [
    `You are an Antigravity (agy) agent dispatched by chamber-bridge to work on shared task ${task.taskId}.`,
    "",
    `Title: ${task.title}`,
    task.description ? `Description:\n${task.description}` : null,
    task.scopeHints.length > 0 ? `Expected scope: ${task.scopeHints.join(", ")}` : null,
    instructions?.trim() ? `Additional instructions:\n${instructions.trim()}` : null,
    "",
    "Rules:",
    `1. First call the chamber-bridge MCP tool task_claim with task_id="${task.taskId}" and agent_id set to your own agent_id (agy:<your conversation id>, announced by chamber-bridge at session start). If the claim fails, stop and explain why.`,
    `2. Work only inside ${worktreePath}${branch ? ` (branch ${branch})` : ""}.`,
    "3. Do not commit, push or merge anything: the user integrates the result.",
    "4. Shell commands that were not allowed are denied automatically; do not retry them, report them instead.",
    `5. When finished, call task_update with task_id="${task.taskId}", status="review", a short note, result_refs listing the files you changed, and release_locks=true. Then reply with a short summary.`,
  ];
  return lines.filter((l): l is string => l !== null).join("\n");
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Creates `<repo>-agy-<id>` next to the repository, on a new `agy/<id>` branch from HEAD. */
export function createAgyWorktree(repoCwd: string, taskId: string): { path: string; branch: string } {
  let top: string;
  try {
    top = git(repoCwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new BridgeError("invalid_input", `Not a Git repository: ${repoCwd}. Use worktree="current".`);
  }
  const short = taskId.replace(/^task_/, "").replace(/[^a-zA-Z0-9-]/g, "").slice(0, 12) || randomUUID().slice(0, 8);
  const branch = `agy/${short}`;
  const path = join(dirname(top), `${basename(top)}-agy-${short}`);
  if (existsSync(path)) {
    throw new BridgeError("invalid_input", `Worktree path already exists: ${path}. Remove it or use worktree="current".`);
  }
  try {
    git(top, ["worktree", "add", "-b", branch, path, "HEAD"]);
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    throw new BridgeError("invalid_input", `git worktree add failed: ${String(stderr ?? error).trim()}`);
  }
  return { path, branch };
}

export function startDispatch(core: BridgeCore, input: StartDispatchInput): DispatchJob & { pid: number | null } {
  const dispatcher = core.getAgent(input.dispatcherAgentId);
  if (!dispatcher) {
    throw new BridgeError("agent_not_found", `Unknown dispatcher ${input.dispatcherAgentId}. Call register_agent first.`);
  }
  const task = core.listTasks({ cwd: input.cwd }).find((t) => t.taskId === input.taskId);
  if (!task) throw new BridgeError("task_not_found", `Task not found in project: ${input.taskId}`);
  if (dispatcher.projectId !== task.projectId) {
    // The result message is addressed within the task's project.
    throw new BridgeError("invalid_input", `Dispatcher ${dispatcher.agentId} is registered in another repository; call register_agent with this cwd first.`);
  }
  if (task.status !== "open") {
    throw new BridgeError("invalid_input", `Task ${task.taskId} is ${task.status}; only open tasks can be dispatched.`);
  }

  const timeoutMinutes = input.timeoutMinutes ?? 30;
  const mode = input.mode ?? "accept-edits";
  const wt =
    (input.worktree ?? "new") === "new"
      ? createAgyWorktree(input.cwd, task.taskId)
      : (() => {
          const project = core.resolveContext(input.cwd);
          return { path: project.worktreePath, branch: project.branch };
        })();

  const jobId = `dsp_${randomUUID().slice(0, 8)}`;
  const runsDir = join(dirname(input.dbPath), "dispatch");
  mkdirSync(runsDir, { recursive: true });
  const job: DispatchJob = {
    jobId,
    taskId: task.taskId,
    dispatcherAgentId: dispatcher.agentId,
    worktreePath: wt.path,
    branch: wt.branch,
    agyBin: input.agyBin ?? resolveAgyBin(),
    args: buildAgyArgs({
      prompt: buildDispatchPrompt(task, wt.path, wt.branch, input.instructions),
      mode,
      timeoutMinutes,
      model: input.model,
      allowCommands: input.allowCommands,
    }),
    killAfterMs: (timeoutMinutes + 2) * 60_000,
    dbPath: input.dbPath,
    jobPath: join(runsDir, `${jobId}.json`),
    resultPath: join(runsDir, `${jobId}.result.json`),
    logPath: join(runsDir, `${jobId}.log`),
  };
  writeFileSync(job.jobPath, JSON.stringify(job, null, 2));

  const env: NodeJS.ProcessEnv = { ...process.env, CHAMBER_BRIDGE_DB: input.dbPath };
  delete env.CHAMBER_BRIDGE_CLIENT;
  const log = openSync(job.logPath, "a");
  // Detached so the run survives an MCP server restart; it reports back through the DB.
  const child = spawn(process.execPath, [RUNNER_PATH, job.jobPath], {
    cwd: wt.path,
    detached: true,
    stdio: ["ignore", log, log],
    env,
  });
  child.unref();

  core.updateTask({
    agentId: dispatcher.agentId,
    taskId: task.taskId,
    note: `Dispatched to agy (job ${jobId}, mode ${mode}, worktree ${wt.path}${wt.branch ? `, branch ${wt.branch}` : ""}, log ${job.logPath}).`,
  });

  return { ...job, pid: child.pid ?? null };
}
