import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeCore } from "../src/core/bridge.ts";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function runHookProcess(mode: string, dbPath: string, payload: unknown): Record<string, unknown> {
  const res = spawnSync(process.execPath, [join(process.cwd(), "src/agy/hook-runner.ts"), mode], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      ...process.env,
      CHAMBER_BRIDGE_DB: dbPath,
    },
  });
  if (res.status !== 0) {
    throw new Error(`Hook exited ${res.status}: ${res.stderr}`);
  }
  return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
}

describe("agy lifecycle hooks (stdin/stdout JSON contract)", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function setupRepoAndDb() {
    const base = mkdtempSync(join(tmpdir(), "cb-agy-hooks-"));
    const mainRepo = join(base, "repo-main");
    const wtAgy = join(base, "repo-wt-agy");
    const dbPath = join(base, "bridge.db");
    git(base, ["init", "-b", "main", mainRepo]);
    git(mainRepo, ["config", "user.email", "test@example.com"]);
    git(mainRepo, ["config", "user.name", "Test"]);
    writeFileSync(join(mainRepo, "README.md"), "# demo\n");
    git(mainRepo, ["add", "README.md"]);
    git(mainRepo, ["commit", "-m", "init"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/agy", wtAgy]);

    const core = new BridgeCore({
      config: { dbPath, defaultTtlMs: 30 * 60_000, maxAutoWakes: 5, pollIntervalMs: 1000 },
    });
    cleanups.push(() => {
      core.close();
      rmSync(base, { recursive: true, force: true });
    });
    return { mainRepo, wtAgy, dbPath, core };
  }

  it("stays silent on SessionStart when solo, and announces peers when OpenChamber is active", () => {
    const { mainRepo, wtAgy, dbPath, core } = setupRepoAndDb();

    // Solo: silent {}
    const solo = runHookProcess("session-start", dbPath, {
      conversationId: "conv-1",
      cwd: wtAgy,
      workspacePaths: [wtAgy],
      hookEventName: "SessionStart",
    });
    expect(solo).toEqual({});

    // Now OpenChamber joins -> new agy session sees peer announcement
    core.registerAgent({ cwd: mainRepo, client: "openchamber", sessionId: "ses-oc", name: "oc-main" });
    const withPeer = runHookProcess("session-start", dbPath, {
      conversationId: "conv-2",
      cwd: wtAgy,
      workspacePaths: [wtAgy],
      hookEventName: "SessionStart",
    });
    expect(withPeer.injectSteps).toBeDefined();
    const steps = withPeer.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
    expect(steps[0]?.systemMessage.systemMessage).toContain("agy:conv-2");
    expect(steps[0]?.systemMessage.systemMessage).toContain("oc-main");
  });

  it("hard-blocks PreToolUse edit_file on paths locked by OpenChamber, while allowing own or unlocked paths", () => {
    const { mainRepo, wtAgy, dbPath, core } = setupRepoAndDb();

    const oc = core.registerAgent({ cwd: mainRepo, client: "openchamber", sessionId: "ses-oc", name: "oc-backend" });
    core.claimScope({ agentId: oc.agent.agentId, paths: ["src/api"], reason: "API refactor" });

    // Locked path -> DENY
    const denied = runHookProcess("pre-tool-use", dbPath, {
      conversationId: "conv-agy",
      cwd: wtAgy,
      hookEventName: "PreToolUse",
      toolCall: {
        id: "call_1",
        name: "edit_file",
        args: { Path: join(wtAgy, "src/api/users.ts") },
      },
    });
    expect(denied.decision).toBe("deny");
    expect(String(denied.reason)).toContain("oc-backend");
    expect(String(denied.reason)).toContain("src/api");

    // Unlocked path -> ALLOW (default-open)
    const allowed = runHookProcess("pre-tool-use", dbPath, {
      conversationId: "conv-agy",
      cwd: wtAgy,
      hookEventName: "PreToolUse",
      toolCall: {
        id: "call_2",
        name: "write_file",
        args: { Path: join(wtAgy, "src/ui/Button.tsx") },
      },
    });
    expect(allowed.decision).toBe("allow");
  });

  it("injects undelivered peer messages once via PreInvocation and stays silent thereafter", () => {
    const { mainRepo, wtAgy, dbPath, core } = setupRepoAndDb();

    const oc = core.registerAgent({ cwd: mainRepo, client: "openchamber", sessionId: "ses-oc", name: "oc-backend" });
    runHookProcess("session-start", dbPath, { conversationId: "conv-agy", cwd: wtAgy });

    // Nothing yet -> silent
    const empty = runHookProcess("pre-invocation", dbPath, { conversationId: "conv-agy", cwd: wtAgy });
    expect(empty).toEqual({});

    // OpenChamber sends handover -> injected once on next PreInvocation
    core.postMessage({
      fromAgentId: oc.agent.agentId,
      to: "agy:conv-agy",
      kind: "handover",
      body: "Backend schema updated, ready for UI integration",
    });

    const delivered = runHookProcess("pre-invocation", dbPath, { conversationId: "conv-agy", cwd: wtAgy });
    const steps = delivered.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
    expect(steps).toHaveLength(1);
    expect(steps[0]?.systemMessage.systemMessage).toContain("Backend schema updated");

    // Next PreInvocation does NOT re-inject the same message
    const second = runHookProcess("pre-invocation", dbPath, { conversationId: "conv-agy", cwd: wtAgy });
    expect(second).toEqual({});
  });
});
