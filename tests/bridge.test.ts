import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeCore } from "../src/core/bridge.ts";
import { BridgeError } from "../src/core/errors.ts";
import type { ProjectContext } from "../src/core/types.ts";

describe("BridgeCore", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function setup(maxAutoWakes = 2) {
    const dir = mkdtempSync(join(tmpdir(), "cb-core-"));
    let nowMs = 1_700_000_000_000;
    const wtMain = join(dir, "wt-openchamber");
    const wtAgy = join(dir, "wt-agy");
    const resolveProject = (cwd: string): ProjectContext => {
      if (cwd.startsWith(wtAgy)) {
        return { projectId: join(dir, ".git"), worktreePath: wtAgy, branch: "feat/agy", isGitRepo: true };
      }
      return { projectId: join(dir, ".git"), worktreePath: wtMain, branch: "main", isGitRepo: true };
    };
    const core = new BridgeCore({
      config: {
        dbPath: join(dir, "bridge.db"),
        defaultTtlMs: 30 * 60_000,
        maxAutoWakes,
        pollIntervalMs: 1000,
      },
      clock: { now: () => nowMs },
      resolveProject,
    });
    cleanups.push(() => {
      core.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return {
      core,
      wtMain,
      wtAgy,
      advanceMs: (ms: number) => {
        nowMs += ms;
      },
    };
  }

  it("registers agents across worktrees, warns when sharing same worktree, and expires stale leases", () => {
    const { core, wtMain, wtAgy, advanceMs } = setup();

    const oc = core.registerAgent({
      cwd: wtMain,
      client: "openchamber",
      sessionId: "ses_1",
      name: "oc-backend",
      summary: "Working on API",
    });
    expect(oc.sameWorktreeWarning).toBeNull();
    expect(oc.activePeers).toHaveLength(0);

    const agy = core.registerAgent({
      cwd: wtAgy,
      client: "agy",
      sessionId: "conv_1",
      name: "agy-frontend",
    });
    expect(agy.sameWorktreeWarning).toBeNull();
    expect(agy.activePeers.map((p) => p.name)).toEqual(["oc-backend"]);

    // Registering a second agent in the SAME worktree triggers warning
    const agySameWt = core.registerAgent({
      cwd: wtMain,
      client: "agy",
      sessionId: "conv_same",
      name: "agy-same",
    });
    expect(agySameWt.sameWorktreeWarning).toContain("SAME worktree");

    // Claim lock with oc-backend, then advance past 30 min TTL -> agent becomes stale & lock expires
    core.claimScope({ agentId: oc.agent.agentId, paths: ["src/api"], reason: "API refactor" });
    advanceMs(31 * 60_000);

    const listed = core.listAgents(wtAgy);
    const ocAfter = listed.agents.find((a) => a.agentId === oc.agent.agentId);
    expect(ocAfter?.status).toBe("stale");
    expect(listed.locks).toHaveLength(0);
  });

  it("enforces atomic claim_scope overlaps and default-open hard blocking on file edits", () => {
    const { core, wtMain, wtAgy } = setup();

    const oc = core.registerAgent({ cwd: wtMain, client: "openchamber", sessionId: "ses_1", name: "oc" });
    const agy = core.registerAgent({ cwd: wtAgy, client: "agy", sessionId: "conv_1", name: "agy" });

    // Default-open: unlocked files are editable by anyone
    expect(
      core.evaluateToolWrite({
        cwd: wtAgy,
        toolName: "edit_file",
        toolArgs: { Path: join(wtAgy, "src/api/users.ts") },
        callerAgentId: agy.agent.agentId,
      }).allowed,
    ).toBe(true);

    // OpenChamber claims src/api
    core.claimScope({ agentId: oc.agent.agentId, paths: ["src/api"], reason: "Refactor endpoints" });

    // agy trying to claim overlapping child fails atomically (even the non-overlapping path isn't claimed)
    expect(() =>
      core.claimScope({
        agentId: agy.agent.agentId,
        paths: ["src/ui", "src/api/users.ts"],
        reason: "UI + API",
      }),
    ).toThrow(BridgeError);
    expect(core.checkLocks({ cwd: wtAgy }).locks.map((l) => l.scopePath)).toEqual(["src/api"]);

    // Hard block: agy editing src/api/users.ts is DENIED
    const blocked = core.evaluateToolWrite({
      cwd: wtAgy,
      toolName: "edit_file",
      toolArgs: { Path: join(wtAgy, "src/api/users.ts") },
      callerAgentId: agy.agent.agentId,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.conflicts).toHaveLength(1);
    expect(blocked.conflicts[0]?.existingLock.agentName).toBe("oc");

    // Own agent editing src/api/users.ts is ALLOWED
    const ownEdit = core.evaluateToolWrite({
      cwd: wtMain,
      toolName: "edit",
      toolArgs: { filePath: join(wtMain, "src/api/users.ts") },
      callerClient: "openchamber",
      callerSessionId: "ses_1",
    });
    expect(ownEdit.allowed).toBe(true);

    // Unrelated sibling directory src/api-v2 is ALLOWED for agy
    expect(
      core.evaluateToolWrite({
        cwd: wtAgy,
        toolName: "write_file",
        toolArgs: { Path: join(wtAgy, "src/api-v2/index.ts") },
        callerAgentId: agy.agent.agentId,
      }).allowed,
    ).toBe(true);

    // File outside repo (e.g. /tmp/notes.md) is ALLOWED for agy
    expect(
      core.evaluateToolWrite({
        cwd: wtAgy,
        toolName: "write_file",
        toolArgs: { Path: "/tmp/notes.md" },
        callerAgentId: agy.agent.agentId,
      }).allowed,
    ).toBe(true);
  });

  it("filters OpenChamber wake messages by kind and enforces the anti-ping-pong circuit breaker", () => {
    const { core, wtMain, wtAgy } = setup(2);

    const oc = core.registerAgent({ cwd: wtMain, client: "openchamber", sessionId: "ses_oc", name: "oc" });
    const agy = core.registerAgent({ cwd: wtAgy, client: "agy", sessionId: "conv_agy", name: "agy" });

    // Passive 'info' message does NOT trigger wake
    core.postMessage({ fromAgentId: agy.agent.agentId, to: "oc", kind: "info", body: "FYI build green" });
    expect(core.claimOpenChamberWakeBatches().batches).toHaveLength(0);

    // Still readable via pull inbox
    const pulled = core.readInbox({ agentId: oc.agent.agentId, markDelivered: false });
    expect(pulled).toHaveLength(1);
    expect(pulled[0]?.kind).toBe("info");

    // Wake #1: review_request
    core.postMessage({ fromAgentId: agy.agent.agentId, to: "oc", kind: "review_request", body: "Please review PR" });
    const wake1 = core.claimOpenChamberWakeBatches();
    expect(wake1.batches).toHaveLength(1);
    expect(wake1.batches[0]?.messages).toHaveLength(1);

    // Wake #2: question
    core.postMessage({ fromAgentId: agy.agent.agentId, to: "oc", kind: "question", body: "Which port?" });
    const wake2 = core.claimOpenChamberWakeBatches();
    expect(wake2.batches).toHaveLength(1);

    // Wake #3: tripped circuit breaker (maxAutoWakes = 2)!
    core.postMessage({ fromAgentId: agy.agent.agentId, to: "oc", kind: "handover", body: "Ready to merge" });
    const wake3 = core.claimOpenChamberWakeBatches();
    expect(wake3.batches).toHaveLength(0);
    expect(wake3.circuitBreakerBlockedAgents).toEqual([oc.agent.agentId]);

    // Human turn resets the circuit breaker -> pending handover now wakes!
    core.recordHumanTurn(oc.agent.agentId);
    const wake4 = core.claimOpenChamberWakeBatches();
    expect(wake4.batches).toHaveLength(1);
    expect(wake4.batches[0]?.messages[0]?.kind).toBe("handover");
  });

  it("supports shared task backlog with dependencies, atomic scope claiming, and lock release on done", () => {
    const { core, wtMain, wtAgy } = setup();

    const oc = core.registerAgent({ cwd: wtMain, client: "openchamber", sessionId: "ses_1", name: "oc" });
    const agy = core.registerAgent({ cwd: wtAgy, client: "agy", sessionId: "conv_1", name: "agy" });

    const t1 = core.createTask({
      cwd: wtMain,
      createdBy: oc.agent.agentId,
      title: "Implement auth API",
      scopeHints: ["src/auth"],
      priority: "high",
    });
    const t2 = core.createTask({
      cwd: wtMain,
      createdBy: oc.agent.agentId,
      title: "Build login UI",
      scopeHints: ["src/ui/login"],
      dependsOn: [t1.taskId],
    });

    // t2 cannot be claimed before t1 is done
    expect(() => core.claimTask({ agentId: agy.agent.agentId, taskId: t2.taskId })).toThrow(/dependencies not done/i);

    // oc claims t1 -> automatically locks src/auth
    const claimed1 = core.claimTask({ agentId: oc.agent.agentId, taskId: t1.taskId, claimScopes: true });
    expect(claimed1.task.status).toBe("in_progress");
    expect(claimed1.claimedLocks.map((l) => l.scopePath)).toEqual(["src/auth"]);

    // oc completes t1 with releaseLocks: true
    const done1 = core.updateTask({
      agentId: oc.agent.agentId,
      taskId: t1.taskId,
      status: "done",
      note: "Committed on feat/auth",
      resultRefs: ["commit:abc123"],
      releaseLocks: true,
    });
    expect(done1.task.status).toBe("done");
    expect(done1.releasedLockCount).toBe(1);

    // Now agy can claim t2
    const claimed2 = core.claimTask({ agentId: agy.agent.agentId, taskId: t2.taskId });
    expect(claimed2.task.assigneeName).toBe("agy");
    expect(claimed2.claimedLocks.map((l) => l.scopePath)).toEqual(["src/ui/login"]);
  });
});
