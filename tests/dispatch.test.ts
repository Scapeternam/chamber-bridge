import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAgyArgs, buildDispatchPrompt, startDispatch, type DispatchJob } from "../src/agy/dispatch.ts";
import { parseAgyOutput, runDispatchJob } from "../src/agy/dispatch-runner.ts";
import { BridgeCore } from "../src/core/bridge.ts";

const SRC = join(process.cwd(), "src");
// Fake agy: claims the task named in its prompt through the bridge (as the real one does over MCP),
// unless FAKE_AGY=lazy (exits SUCCESS without doing anything) or FAKE_AGY=fail.
const FAKE_AGY = `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  if (process.env.FAKE_AGY === "fail") {
    process.stderr.write("boom\\n");
    process.exit(1);
  }
  if (process.env.FAKE_AGY !== "lazy") {
    const { BridgeCore } = await import(${JSON.stringify(join(SRC, "core/bridge.ts"))});
    const { readConfig } = await import(${JSON.stringify(join(SRC, "config.ts"))});
    const taskId = process.argv.join(" ").match(/task_id="(task_[^"]+)"/)[1];
    const core = new BridgeCore({ config: readConfig(process.env) });
    core.registerAgent({ cwd: process.cwd(), client: "agy", agentId: "agy:conv-test", sessionId: "conv-test" });
    core.claimTask({ agentId: "agy:conv-test", taskId });
    core.close();
    fs.writeFileSync("agy-output.txt", "hi\\n");
  }
  console.log("jetski: some warning");
  console.log(JSON.stringify({ conversation_id: "conv-test", status: "SUCCESS", response: "Created agy-output.txt", denied_actions: [{ action: "command", display_name: "Bash" }] }));
})();
`;

describe("dispatch_agy", () => {
  const cleanups: (() => void)[] = [];
  const savedFake = process.env.FAKE_AGY;

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    if (savedFake === undefined) delete process.env.FAKE_AGY;
    else process.env.FAKE_AGY = savedFake;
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
    return { dir, repo, fakeAgy, dbPath, core, oc: oc.agent, task };
  }

  async function waitFor(path: string, timeoutMs = 15_000): Promise<void> {
    const start = Date.now();
    while (!existsSync(path)) {
      if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${path}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  it("builds headless agy args with allow-rules and a prompt that names the task and its rules", () => {
    const args = buildAgyArgs({ prompt: "do it", mode: "accept-edits", timeoutMinutes: 30, model: "m1", allowCommands: ["npm test", " "], mcpServerName: "cb" });
    expect(args.slice(0, 10)).toEqual(["-p", "do it", "--output-format", "json", "--mode", "accept-edits", "--print-timeout", "30m", "--model", "m1"]);
    expect(args[10]).toBe("--settings");
    // --settings replaces the user's allow-list, so the bridge MCP tools must always be listed.
    const allow: string[] = JSON.parse(args[11]!).permissions.allow;
    expect(allow).toContain("mcp(cb/task_claim)");
    expect(allow).toContain("mcp(cb/task_update)");
    expect(allow).not.toContain("mcp(cb/dispatch_agy)");
    expect(allow.at(-1)).toBe("command(npm test)");
    expect(allow).toHaveLength(12);

    const { task } = setup();
    const prompt = buildDispatchPrompt(task, "/wt", "agy/x", "Keep it short");
    expect(prompt).toContain(`task_claim with task_id="${task.taskId}"`);
    expect(prompt).toContain("Work only inside /wt (branch agy/x)");
    expect(prompt).toContain("Do not commit");
    expect(prompt).toContain("Keep it short");
  });

  it("parses the agy JSON line even after warning lines", () => {
    expect(parseAgyOutput('jetski: warn\n{"status":"SUCCESS","conversation_id":"c"}\n')).toEqual({ status: "SUCCESS", conversation_id: "c" });
    expect(parseAgyOutput("no json here")).toBeNull();
  });

  it("runs agy in a new worktree and hands the result back to the dispatcher", async () => {
    const { repo, fakeAgy, dbPath, core, oc, task } = setup();
    delete process.env.FAKE_AGY;

    const job = startDispatch(core, { cwd: repo, taskId: task.taskId, dispatcherAgentId: oc.agentId, dbPath, agyBin: fakeAgy });
    expect(job.branch).toMatch(/^agy\//);
    expect(job.worktreePath).toMatch(/repo-agy-/);
    await waitFor(job.resultPath);

    const result = JSON.parse(readFileSync(job.resultPath, "utf8"));
    expect(result.ok).toBe(true);
    expect(result.conversationId).toBe("conv-test");
    expect(readFileSync(join(job.worktreePath, "agy-output.txt"), "utf8")).toBe("hi\n");
    expect(existsSync(join(repo, "agy-output.txt"))).toBe(false);

    const [msg] = core.readInbox({ agentId: oc.agentId });
    expect(msg?.kind).toBe("handover");
    expect(msg?.taskId).toBe(task.taskId);
    expect(msg?.body).toContain("agy-output.txt");
    expect(msg?.body).toContain("Denied actions (allow them with allow_commands): Bash");
    expect(core.getAgent("agy:conv-test")?.status).toBe("offline");

    const updated = core.listTasks({ cwd: repo }).find((t) => t.taskId === task.taskId);
    expect(updated?.status).toBe("review");
    expect(updated?.notes.map((n) => n.note).join("\n")).toContain(`Dispatched to agy (job ${job.jobId}`);
  });

  it.each([
    ["fail", "boom"],
    ["lazy", "agy never claimed the task"],
  ])("reports a %s run as a blocker and marks the task blocked", async (mode, expected) => {
    const { repo, fakeAgy, dbPath, core, oc, task } = setup();
    process.env.FAKE_AGY = mode;
    const job: DispatchJob = {
      jobId: "dsp_fail",
      taskId: task.taskId,
      dispatcherAgentId: oc.agentId,
      worktreePath: repo,
      branch: null,
      agyBin: fakeAgy,
      args: [],
      killAfterMs: 10_000,
      dbPath,
      jobPath: join(repo, "..", "job.json"),
      resultPath: join(repo, "..", "result.json"),
      logPath: join(repo, "..", "job.log"),
    };

    const result = await runDispatchJob(job);
    expect(result.ok).toBe(false);
    const [msg] = core.readInbox({ agentId: oc.agentId });
    expect(msg?.kind).toBe("blocker");
    expect(msg?.body).toContain(expected);
    expect(core.listTasks({ cwd: repo }).find((t) => t.taskId === task.taskId)?.status).toBe("blocked");
  });

  it("refuses unknown dispatchers and tasks that are not open", () => {
    const { repo, dbPath, core, oc, task } = setup();
    expect(() => startDispatch(core, { cwd: repo, taskId: task.taskId, dispatcherAgentId: "openchamber:nobody", dbPath })).toThrow(/Unknown dispatcher/);
    core.claimTask({ agentId: oc.agentId, taskId: task.taskId });
    expect(() => startDispatch(core, { cwd: repo, taskId: task.taskId, dispatcherAgentId: oc.agentId, dbPath, worktree: "current" })).toThrow(/only open tasks/);
  });
});
