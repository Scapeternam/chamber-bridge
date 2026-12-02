#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { readConfig } from "../config.ts";
import { BridgeCore } from "../core/bridge.ts";
import { BridgeError } from "../core/errors.ts";
import { AcpConnection, methodNotFound } from "./acp-client.ts";
import { AGY_BRIDGE_SERVER_NAME, AGY_BRIDGE_TOOLS, bridgeMcpServer, buildDispatchPrompt, DISPATCH_JOB_FORMAT, type DispatchJob } from "./dispatch.ts";

export interface AgyRunOutcome {
  exitCode: number | null;
  timedOut: boolean;
  conversationId: string | null;
  /** ACP stop reason of the dispatch prompt ("end_turn" when agy finished its turn). */
  stopReason: string | null;
  response: string;
  /** Every Permission request agy made and whether it passed. */
  permissions: Array<{ tool: string; allowed: boolean }>;
  /** Why the run could not complete (agy did not start, a request failed, ...). */
  error: string | null;
  stderrTail: string;
}

export interface DispatchResult {
  jobId: string;
  taskId: string;
  ok: boolean;
  conversationId: string | null;
  agyAgentId: string;
  messageId: string | null;
  changes: string[];
}

const tail = (text: string, max: number) => (text.length > max ? `…${text.slice(-max)}` : text);

interface PermissionToolCall {
  name?: string;
  kind?: string;
  title?: string;
  rawInput?: Record<string, unknown>;
  args?: Record<string, unknown>;
}

const BRIDGE_TOOL_NAMES = new Set(AGY_BRIDGE_TOOLS.map((t) => `mcp_${AGY_BRIDGE_SERVER_NAME}_${t}`));

/** Shell characters that chain, substitute or redirect: with them one Allowed command could carry any other. */
const SHELL_CONTROL = /[;&|<>`$()\n\r]/;

/** A command is allowed when it equals an Allowed command or starts with one followed by plain arguments. */
export function isAllowedCommand(commandLine: string, allowCommands: readonly string[]): boolean {
  const command = commandLine.trim();
  if (SHELL_CONTROL.test(command)) return false;
  return allowCommands.some((allowed) => command === allowed || command.startsWith(`${allowed} `));
}

/** Without a way to ask Teach yet, a Permission request passes only for bridge tools and Allowed commands. */
export function permits(toolCall: PermissionToolCall, allowCommands: readonly string[]): boolean {
  // agy 1.5.20 sends `name` ("mcp_chamber-bridge_task_claim") and `title` ("Run mcp_chamber-bridge_task_claim").
  const toolName = toolCall.name ?? toolCall.title?.replace(/^Run /, "");
  if (toolName && BRIDGE_TOOL_NAMES.has(toolName)) return true;
  if (toolCall.kind !== "execute") return false;
  const commandLine = toolCall.rawInput?.CommandLine ?? toolCall.args?.CommandLine;
  return typeof commandLine === "string" && isAllowedCommand(commandLine, allowCommands);
}

function permissionAnswer(options: Array<{ optionId: string; kind?: string }>, allow: boolean) {
  const option = options.find((o) => o.kind === (allow ? "allow_once" : "reject_once")) ?? options.find((o) => o.kind?.startsWith(allow ? "allow" : "reject"));
  return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
}

export function runAgy(core: BridgeCore, job: DispatchJob): Promise<AgyRunOutcome> {
  return new Promise((resolve) => {
    const outcome: AgyRunOutcome = {
      exitCode: null,
      timedOut: false,
      conversationId: null,
      stopReason: null,
      response: "",
      permissions: [],
      error: null,
      stderrTail: "",
    };
    let stderr = "";
    const child = spawn(job.agyBin, ["acp"], { cwd: job.worktreePath, stdio: ["pipe", "pipe", "pipe"], env: process.env });
    const exited = new Promise<void>((done) => child.on("close", (code) => {
      outcome.exitCode = code;
      done();
    }));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = tail(stderr + chunk.toString("utf8"), 8000);
    });
    const timer = setTimeout(() => {
      outcome.timedOut = true;
      child.kill("SIGTERM");
    }, job.killAfterMs);

    const conn = new AcpConnection(child, {
      onRequest: (method, params) => {
        if (method === "session/request_permission") {
          const toolCall = (params.toolCall ?? {}) as PermissionToolCall;
          const allow = permits(toolCall, job.allowCommands);
          outcome.permissions.push({ tool: toolCall.title ?? toolCall.name ?? "unknown tool", allowed: allow });
          return permissionAnswer((params.options ?? []) as Array<{ optionId: string; kind?: string }>, allow);
        }
        // Questions reach Teach in a later step; until then agy decides on its own.
        if (method === "elicitation/create") return { action: "decline" };
        throw methodNotFound(method);
      },
      onNotification: (method, params) => {
        const update = params.update as { sessionUpdate?: string; content?: { type?: string; text?: string } } | undefined;
        if (method === "session/update" && update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
          outcome.response += update.content.text ?? "";
        }
      },
    });

    const drive = async () => {
      await conn.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: "chamber-bridge", version: "0.1.0" },
      });
      const session = await conn.request<{ sessionId: string }>("session/new", {
        cwd: job.worktreePath,
        mcpServers: [bridgeMcpServer(job.dbPath)],
      });
      outcome.conversationId = session.sessionId;
      const agentId = `agy:${session.sessionId}`;
      // agy's SessionStart hook registers it too; doing it here makes task_claim independent of the hook.
      core.registerAgent({ cwd: job.worktreePath, client: "agy", agentId, sessionId: session.sessionId, name: `agy-${job.jobId}` });
      await conn.request("session/set_config_option", { sessionId: session.sessionId, configId: "mode", value: job.mode });
      if (job.model) await conn.request("session/set_config_option", { sessionId: session.sessionId, configId: "model", value: job.model });
      const task = core.listTasks({ cwd: job.worktreePath }).find((t) => t.taskId === job.taskId);
      if (!task) throw new BridgeError("task_not_found", `Task not found in project: ${job.taskId}`);
      const prompt = buildDispatchPrompt(task, job.worktreePath, job.branch, agentId, job.instructions);
      const result = await conn.request<{ stopReason?: string }>("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: prompt }],
      });
      outcome.stopReason = result?.stopReason ?? null;
    };

    drive()
      .catch((error: unknown) => {
        outcome.error = error instanceof Error ? error.message : String(error);
      })
      .then(async () => {
        conn.end();
        // SIGKILL: a stuck agy must not keep the runner from reporting back.
        const grace = setTimeout(() => child.kill("SIGKILL"), 5_000);
        await exited;
        clearTimeout(grace);
        clearTimeout(timer);
        outcome.stderrTail = tail(stderr.trim(), 2000);
        resolve(outcome);
      });
  });
}

function worktreeChanges(worktreePath: string): string[] {
  try {
    return execFileSync("git", ["status", "--short"], { cwd: worktreePath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .map((l) => l.trimEnd())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Records the outcome in chamber-bridge: task note/status, message to the dispatcher, agy agent offline. */
export function finalizeDispatch(core: BridgeCore, job: DispatchJob, outcome: AgyRunOutcome): DispatchResult {
  const conversationId = outcome.conversationId;
  const agyAgentId = conversationId ? `agy:${conversationId}` : `agy:${job.jobId}`;
  const task = core.listTasks({ cwd: job.worktreePath }).find((t) => t.taskId === job.taskId);
  // agy can end its turn after doing nothing (e.g. its task_claim was refused).
  const neverClaimed = task?.status === "open";
  const finishedTurn = !outcome.timedOut && !outcome.error && outcome.stopReason === "end_turn";
  const ok = finishedTurn && !neverClaimed;
  const changes = worktreeChanges(job.worktreePath);
  const denied = outcome.permissions.filter((p) => !p.allowed).map((p) => p.tool);

  // The dispatcher must be active to be woken (OpenChamber delivery skips stale/offline agents).
  const dispatcher = core.getAgent(job.dispatcherAgentId);
  if (dispatcher && dispatcher.status !== "active") {
    core.registerAgent({
      cwd: dispatcher.worktreePath,
      client: dispatcher.client,
      agentId: dispatcher.agentId,
      sessionId: dispatcher.sessionId,
      name: dispatcher.name,
      summary: dispatcher.summary,
    });
  }

  const existing = core.getAgent(agyAgentId);
  core.registerAgent({
    cwd: job.worktreePath,
    client: "agy",
    agentId: agyAgentId,
    sessionId: conversationId,
    name: existing?.name ?? `agy-${job.jobId}`,
  });

  const failure = outcome.timedOut
    ? "timed out"
    : outcome.error
      ? outcome.error
      : outcome.stopReason !== "end_turn"
        ? `agy stopped: ${outcome.stopReason ?? "no stop reason"}`
        : "agy never claimed the task";
  const headline = ok ? `agy finished task ${job.taskId}.` : `agy did not finish task ${job.taskId} (${failure}).`;
  const body = [
    headline,
    `Worktree: ${job.worktreePath}${job.branch ? ` (branch ${job.branch})` : ""}`,
    conversationId ? `Conversation: ${conversationId}` : null,
    changes.length > 0 ? `Uncommitted changes:\n${changes.slice(0, 40).join("\n")}` : "No uncommitted changes in the worktree.",
    denied.length > 0 ? `Denied actions: ${denied.join(", ")}` : null,
    outcome.response.trim() ? `agy summary:\n${tail(outcome.response.trim(), 1500)}` : null,
    !ok && outcome.stderrTail ? `stderr:\n${outcome.stderrTail}` : null,
    `Log: ${job.logPath}`,
  ]
    .filter((l): l is string => l !== null)
    .join("\n\n");

  if (task) {
    const stillRunning = task.status === "open" || task.status === "in_progress";
    core.updateTask({
      agentId: agyAgentId,
      taskId: job.taskId,
      status: stillRunning ? (ok ? "review" : "blocked") : undefined,
      note: headline,
      resultRefs: job.branch ? [job.branch] : undefined,
    });
  }

  let messageId: string | null = null;
  try {
    messageId = core.postMessage({
      fromAgentId: agyAgentId,
      to: dispatcher ? dispatcher.agentId : "all",
      kind: ok ? "handover" : "blocker",
      body,
      taskId: job.taskId,
      refs: [job.worktreePath, ...(job.branch ? [job.branch] : [])],
    }).messageId;
  } catch (error) {
    console.error("chamber-bridge dispatch: could not post the result message:", error instanceof Error ? error.message : String(error));
  } finally {
    // agy never unregisters itself: without this it lingers as an active ghost.
    core.unregisterAgent(agyAgentId);
  }

  const result: DispatchResult = { jobId: job.jobId, taskId: job.taskId, ok, conversationId, agyAgentId, messageId, changes };
  writeFileSync(job.resultPath, JSON.stringify({ ...result, outcome }, null, 2));
  return result;
}

function staleJobOutcome(job: DispatchJob): AgyRunOutcome {
  return {
    exitCode: null,
    timedOut: false,
    conversationId: null,
    stopReason: null,
    response: "",
    permissions: [],
    error: `job format ${job.format ?? "1 (agy -p)"} was written by another chamber-bridge version than this runner (format ${DISPATCH_JOB_FORMAT}); agy was not started; restart the chamber-bridge MCP server, then dispatch again`,
    stderrTail: "",
  };
}

export async function runDispatchJob(job: DispatchJob): Promise<DispatchResult> {
  const core = new BridgeCore({ config: readConfig({ ...process.env, CHAMBER_BRIDGE_DB: job.dbPath }) });
  try {
    const outcome = job.format === DISPATCH_JOB_FORMAT ? await runAgy(core, job) : staleJobOutcome(job);
    return finalizeDispatch(core, job, outcome);
  } finally {
    core.close();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const jobPath = process.argv[2];
  if (!jobPath) {
    console.error("usage: dispatch-runner.ts <job.json>");
    process.exit(2);
  }
  const job = JSON.parse(readFileSync(jobPath, "utf8")) as DispatchJob;
  runDispatchJob(job)
    .then((result) => console.log(`chamber-bridge dispatch ${result.jobId}: ok=${result.ok}`))
    .catch((error: unknown) => {
      console.error("chamber-bridge dispatch failed:", error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
