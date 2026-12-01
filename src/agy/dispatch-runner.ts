#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { readConfig } from "../config.ts";
import { BridgeCore } from "../core/bridge.ts";
import type { DispatchJob } from "./dispatch.ts";

/** The JSON object `agy -p --output-format json` prints on stdout. */
export interface AgyPrintOutput {
  conversation_id?: string;
  status?: string;
  response?: string;
  denied_actions?: Array<{ action?: string; display_name?: string }>;
}

export interface AgyRunOutcome {
  exitCode: number | null;
  timedOut: boolean;
  output: AgyPrintOutput | null;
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

/** agy may print warnings before its JSON; take the last line that parses as an object. */
export function parseAgyOutput(stdout: string): AgyPrintOutput | null {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!line.startsWith("{")) continue;
    try {
      return JSON.parse(line) as AgyPrintOutput;
    } catch {
      // keep scanning
    }
  }
  return null;
}

export function runAgy(job: DispatchJob): Promise<AgyRunOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, timedOut, output: parseAgyOutput(stdout), stderrTail: tail(stderr.trim(), 2000) });
    };
    const child = spawn(job.agyBin, job.args, { cwd: job.worktreePath, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, job.killAfterMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = tail(stderr + chunk.toString("utf8"), 8000);
    });
    child.on("error", (error) => {
      stderr += `\n${error.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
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
  const conversationId = outcome.output?.conversation_id?.trim() || null;
  const agyAgentId = conversationId ? `agy:${conversationId}` : `agy:${job.jobId}`;
  const denied = (outcome.output?.denied_actions ?? []).map((d) => d.display_name ?? d.action ?? "unknown");
  const task = core.listTasks({ cwd: job.worktreePath }).find((t) => t.taskId === job.taskId);
  // agy can exit with SUCCESS after doing nothing (e.g. its task_claim was denied).
  const neverClaimed = task?.status === "open";
  const ok = !outcome.timedOut && outcome.exitCode === 0 && outcome.output?.status === "SUCCESS" && !neverClaimed;
  const changes = worktreeChanges(job.worktreePath);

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
    : outcome.exitCode !== 0 || outcome.output?.status !== "SUCCESS"
      ? `exit ${outcome.exitCode ?? "error"}, status ${outcome.output?.status ?? "no JSON output"}`
      : "agy never claimed the task";
  const headline = ok ? `agy finished task ${job.taskId}.` : `agy did not finish task ${job.taskId} (${failure}).`;
  const body = [
    headline,
    `Worktree: ${job.worktreePath}${job.branch ? ` (branch ${job.branch})` : ""}`,
    conversationId ? `Conversation: ${conversationId} (resume with: agy -r ${conversationId} -p "...")` : null,
    changes.length > 0 ? `Uncommitted changes:\n${changes.slice(0, 40).join("\n")}` : "No uncommitted changes in the worktree.",
    denied.length > 0 ? `Denied actions (allow them with allow_commands): ${denied.join(", ")}` : null,
    outcome.output?.response?.trim() ? `agy summary:\n${tail(outcome.output.response.trim(), 1500)}` : null,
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
    // Headless agy never unregisters itself: without this it lingers as an active ghost.
    core.unregisterAgent(agyAgentId);
  }

  const result: DispatchResult = { jobId: job.jobId, taskId: job.taskId, ok, conversationId, agyAgentId, messageId, changes };
  writeFileSync(job.resultPath, JSON.stringify({ ...result, outcome }, null, 2));
  return result;
}

export async function runDispatchJob(job: DispatchJob): Promise<DispatchResult> {
  const outcome = await runAgy(job);
  const core = new BridgeCore({ config: readConfig({ ...process.env, CHAMBER_BRIDGE_DB: job.dbPath }) });
  try {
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
