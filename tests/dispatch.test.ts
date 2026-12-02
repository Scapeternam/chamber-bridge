import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DISPATCH_JOB_FORMAT, startDispatch, type DispatchJob } from "../src/agy/dispatch.ts";
import { runDispatchJob } from "../src/agy/dispatch-runner.ts";
import { BridgeCore } from "../src/core/bridge.ts";

const SRC = join(process.cwd(), "src");
// Fake `agy acp`: speaks ACP JSON-RPC on stdio like agy 1.5.20 (payload shapes copied from a real probe).
// On a prompt it asks permission for the bridge tool task_claim and for two shell commands, claims the
// task through the database of the chamber-bridge MCP server it was given, and writes agy-output.txt.
// FAKE_AGY=lazy ends the turn without doing anything; FAKE_AGY=fail exits 1 at start.
// Everything it receives is recorded in FAKE_AGY_LOG.
const FAKE_AGY = `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
if (process.env.FAKE_AGY === "fail") {
  process.stderr.write("boom\\n");
  process.exit(1);
}
const seen = { argv: process.argv.slice(2), configs: [], prompts: [], permissions: {} };
const record = () => process.env.FAKE_AGY_LOG && fs.writeFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(seen));
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let nextId = 1;
const waiting = new Map();
const ask = (method, params) => new Promise((resolve) => {
  const id = String(nextId++);
  waiting.set(id, resolve);
  send({ id, method, params });
});
const SESSION = "conv-test";
async function askPermission(name, kind, title, rawInput) {
  const toolCall = { sessionUpdate: "tool_call", toolCallId: "call_" + name, name, args: rawInput, status: "pending", kind, title, rawInput };
  const result = await ask("session/request_permission", {
    sessionId: SESSION,
    toolCall,
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
  });
  const chosen = result && result.outcome && result.outcome.optionId;
  seen.permissions[title] = chosen;
  record();
  return chosen === "allow";
}
async function work(text) {
  if (process.env.FAKE_AGY !== "lazy") {
    if (await askPermission("mcp_chamber-bridge_task_claim", "other", "Run mcp_chamber-bridge_task_claim", { task_id: "x" })) {
      // Like the real chamber-bridge MCP server: same database, no registration of its own.
      const { BridgeCore } = await import(${JSON.stringify(join(SRC, "core/bridge.ts"))});
      const { readConfig } = await import(${JSON.stringify(join(SRC, "config.ts"))});
      const env = Object.fromEntries(seen.mcpServers[0].env.map((e) => [e.name, e.value]));
      const core = new BridgeCore({ config: readConfig(env) });
      const agentId = text.match(/agent_id="(agy:[^"]+)"/)[1];
      core.claimTask({ agentId, taskId: text.match(/task_id="(task_[^"]+)"/)[1] });
      core.close();
    }
    await askPermission("run_command", "execute", "npm test -- --run", { CommandLine: "npm test -- --run" });
    await askPermission("run_command", "execute", "npm test && rm -rf ~", { CommandLine: "npm test && rm -rf ~" });
    await askPermission("run_command", "execute", "rm -rf build", { CommandLine: "rm -rf build" });
    fs.writeFileSync("agy-output.txt", "hi\\n");
  }
  send({ method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Created agy-output.txt" } } } });
}
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) {
    waiting.get(msg.id)?.(msg.result);
    return;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    seen.clientCapabilities = params.clientCapabilities;
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (method === "session/new") {
    seen.cwd = params.cwd;
    seen.mcpServers = params.mcpServers;
    send({ id, result: { sessionId: SESSION } });
  } else if (method === "session/set_config_option") {
    seen.configs.push([params.configId, params.value]);
    send({ id, result: { configOptions: [] } });
  } else if (method === "session/prompt") {
    const text = params.prompt.map((p) => p.text).join("");
    seen.prompts.push(text);
    record();
    await work(text);
    send({ id, result: { stopReason: "end_turn" } });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
  record();
});
`;

describe("dispatch_agy over ACP", () => {
  const cleanups: (() => void)[] = [];
  const saved = { fake: process.env.FAKE_AGY, log: process.env.FAKE_AGY_LOG };

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    for (const [key, value] of [["FAKE_AGY", saved.fake], ["FAKE_AGY_LOG", saved.log]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function setup() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cb-dispatch-")));
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
    const fakeAgy = join(dir, "fake-agy");
    writeFileSync(fakeAgy, FAKE_AGY);
    chmodSync(fakeAgy, 0o755);
    const dbPath = join(dir, "db", "bridge.db");
    const core = new BridgeCore({
      config: { dbPath, defaultTtlMs: 30 * 60_000, maxAutoWakes: 5, pollIntervalMs: 60_000 },
    });
    cleanups.push(() => {
      core.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const oc = core.registerAgent({ cwd: repo, client: "openchamber", sessionId: "ses_test", name: "oc" });
    const task = core.createTask({ cwd: repo, createdBy: oc.agent.agentId, title: "Write agy-output.txt", scopeHints: ["agy-output.txt"] });
    const fakeLog = join(dir, "fake-agy.json");
    process.env.FAKE_AGY_LOG = fakeLog;
    return { dir, repo, fakeAgy, fakeLog, dbPath, core, oc: oc.agent, task };
  }

  async function waitFor(path: string, logPath: string, timeoutMs = 15_000): Promise<void> {
    const start = Date.now();
    while (!existsSync(path)) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`timeout waiting for ${path}; runner log:\n${existsSync(logPath) ? readFileSync(logPath, "utf8") : "(none)"}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  function jobFor(s: ReturnType<typeof setup>): DispatchJob {
    return {
      format: DISPATCH_JOB_FORMAT,
      jobId: "dsp_direct",
      taskId: s.task.taskId,
      dispatcherAgentId: s.oc.agentId,
      worktreePath: s.repo,
      branch: null,
      agyBin: s.fakeAgy,
      mode: "accept-edits",
      model: null,
      allowCommands: [],
      instructions: null,
      killAfterMs: 10_000,
      dbPath: s.dbPath,
      jobPath: join(s.dir, "job.json"),
      resultPath: join(s.dir, "result.json"),
      logPath: join(s.dir, "job.log"),
    };
  }

  it("runs agy in a new worktree over ACP and hands the result back to the dispatcher", async () => {
    const { repo, fakeAgy, fakeLog, dbPath, core, oc, task } = setup();
    delete process.env.FAKE_AGY;

    const job = startDispatch(core, {
      cwd: repo,
      taskId: task.taskId,
      dispatcherAgentId: oc.agentId,
      dbPath,
      agyBin: fakeAgy,
      model: "m1",
      allowCommands: ["npm test"],
      instructions: "Keep it short",
    });
    expect(job.branch).toMatch(/^agy\//);
    expect(job.worktreePath).toMatch(/repo-agy-/);
    await waitFor(job.resultPath, job.logPath);

    const result = JSON.parse(readFileSync(job.resultPath, "utf8"));
    expect(result.ok).toBe(true);
    expect(result.conversationId).toBe("conv-test");
    expect(readFileSync(join(job.worktreePath, "agy-output.txt"), "utf8")).toBe("hi\n");
    expect(existsSync(join(repo, "agy-output.txt"))).toBe(false);

    const seen = JSON.parse(readFileSync(fakeLog, "utf8"));
    expect(seen.argv).toEqual(["acp"]);
    expect(seen.clientCapabilities.elicitation.form).toBeDefined();
    expect(seen.cwd).toBe(job.worktreePath);
    expect(seen.mcpServers.map((s: { name: string }) => s.name)).toEqual(["chamber-bridge"]);
    expect(seen.configs).toEqual([["mode", "accept-edits"], ["model", "m1"]]);
    const [prompt] = seen.prompts;
    expect(prompt).toContain(`task_id="${task.taskId}"`);
    expect(prompt).toContain('agent_id="agy:conv-test"');
    expect(prompt).toContain(`Work only inside ${job.worktreePath} (branch ${job.branch})`);
    expect(prompt).toContain("Do not commit");
    expect(prompt).toContain("Keep it short");
    // Bridge tools and Allowed commands pass without reaching the dispatcher; anything else is refused for now.
    expect(seen.permissions).toEqual({
      "Run mcp_chamber-bridge_task_claim": "allow",
      "npm test -- --run": "allow",
      "npm test && rm -rf ~": "deny",
      "rm -rf build": "deny",
    });

    const inbox = core.readInbox({ agentId: oc.agentId });
    expect(inbox).toHaveLength(1);
    const [msg] = inbox;
    expect(msg?.kind).toBe("handover");
    expect(msg?.taskId).toBe(task.taskId);
    expect(msg?.body).toContain("agy-output.txt");
    expect(msg?.body).toContain("Denied actions: npm test && rm -rf ~, rm -rf build");
    expect(msg?.body).not.toMatch(/allow_commands|agy -r|-p "/);
    expect(core.getAgent("agy:conv-test")?.status).toBe("offline");

    const updated = core.listTasks({ cwd: repo }).find((t) => t.taskId === task.taskId);
    expect(updated?.status).toBe("review");
    expect(updated?.notes.map((n) => n.note).join("\n")).toContain(`Dispatched to agy (job ${job.jobId}`);
  }, 20_000);

  it.each([
    ["fail", "boom"],
    ["lazy", "agy never claimed the task"],
  ])("reports a %s run as a blocker and marks the task blocked", async (mode, expected) => {
    const s = setup();
    process.env.FAKE_AGY = mode;

    const result = await runDispatchJob(jobFor(s));
    expect(result.ok).toBe(false);
    const [msg] = s.core.readInbox({ agentId: s.oc.agentId });
    expect(msg?.kind).toBe("blocker");
    expect(msg?.body).toContain(expected);
    expect(s.core.listTasks({ cwd: s.repo }).find((t) => t.taskId === s.task.taskId)?.status).toBe("blocked");
  });

  it("reports a job written by another chamber-bridge version as a blocker without starting agy", async () => {
    // A long-running MCP server keeps its old code in memory while the runner is read from disk:
    // a `-p` era job (no mode, prompt baked into args) once reached the ACP runner and failed with "Unknown mode".
    const s = setup();
    const { mode: _mode, allowCommands: _allow, instructions: _instructions, format: _format, ...rest } = jobFor(s);
    const legacy = { ...rest, args: ["-p", "do it", "--output-format", "json"] } as unknown as DispatchJob;

    const result = await runDispatchJob(legacy);
    expect(result.ok).toBe(false);
    expect(existsSync(s.fakeLog)).toBe(false);
    const [msg] = s.core.readInbox({ agentId: s.oc.agentId });
    expect(msg?.kind).toBe("blocker");
    expect(msg?.body).toContain("restart the chamber-bridge MCP server");
  });

  it("refuses unknown dispatchers and tasks that are not open", () => {
    const { repo, dbPath, core, oc, task } = setup();
    expect(() => startDispatch(core, { cwd: repo, taskId: task.taskId, dispatcherAgentId: "openchamber:nobody", dbPath })).toThrow(/Unknown dispatcher/);
    core.claimTask({ agentId: oc.agentId, taskId: task.taskId });
    expect(() => startDispatch(core, { cwd: repo, taskId: task.taskId, dispatcherAgentId: oc.agentId, dbPath, worktree: "current" })).toThrow(/only open tasks/);
  });
});
