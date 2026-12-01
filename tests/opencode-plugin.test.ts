import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeCore } from "../src/core/bridge.ts";
import type { ProjectContext } from "../src/core/types.ts";
import plugin, {
  createToolBeforeGuard,
  deliverPendingWakes,
  type ChatMessageEvent,
  type ToolBeforeEvent,
} from "../src/opencode/plugin.ts";

describe("OpenCode v2 plugin", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function setupCore(maxAutoWakes = 2) {
    const dir = mkdtempSync(join(tmpdir(), "cb-oc-plugin-"));
    const wtMain = join(dir, "wt-oc");
    const wtAgy = join(dir, "wt-agy");
    const dbPath = join(dir, "bridge.db");
    const resolveProject = (cwd: string): ProjectContext => ({
      projectId: join(dir, ".git"),
      worktreePath: cwd.startsWith(wtAgy) ? wtAgy : wtMain,
      branch: cwd.startsWith(wtAgy) ? "feat/agy" : "main",
      isGitRepo: true,
    });
    const core = new BridgeCore({
      config: { dbPath, defaultTtlMs: 30 * 60_000, maxAutoWakes, pollIntervalMs: 60_000 },
      resolveProject,
    });
    cleanups.push(() => {
      core.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return { core, wtMain, wtAgy, dbPath };
  }

  it("hard-blocks execute.before when agy holds an overlapping scope lock, and allows unlocked/own files", () => {
    const { core, wtMain, wtAgy } = setupCore();

    const oc = core.registerAgent({ cwd: wtMain, client: "openchamber", sessionId: "ses_oc", name: "oc" });
    const agy = core.registerAgent({ cwd: wtAgy, client: "agy", sessionId: "conv_agy", name: "agy" });
    core.claimScope({ agentId: agy.agent.agentId, paths: ["src/components"], reason: "UI redesign" });

    const guard = createToolBeforeGuard(core, () => wtMain);

    // Blocked on locked scope
    expect(() =>
      guard({
        tool: "edit",
        sessionID: "ses_oc",
        input: { filePath: join(wtMain, "src/components/Navbar.tsx") },
      }),
    ).toThrow(/chamber-bridge hard lock denied/i);

    // Allowed on unlocked scope (default-open)
    expect(() =>
      guard({
        tool: "write",
        sessionID: "ses_oc",
        input: { filePath: join(wtMain, "src/server/index.ts") },
      }),
    ).not.toThrow();

    // Allowed on read-only tool even inside locked scope
    expect(() =>
      guard({
        tool: "read",
        sessionID: "ses_oc",
        input: { filePath: join(wtMain, "src/components/Navbar.tsx") },
      }),
    ).not.toThrow();

    // Own lock allowed
    core.claimScope({ agentId: oc.agent.agentId, paths: ["src/server"], reason: "API" });
    expect(() =>
      guard({
        tool: "edit",
        sessionID: "ses_oc",
        input: { filePath: join(wtMain, "src/server/routes.ts") },
      }),
    ).not.toThrow();
  });

  it("ignores a non-string cwd and fails open when the lock check itself throws", () => {
    const { core, wtMain, wtAgy } = setupCore();
    core.registerAgent({ cwd: wtMain, client: "openchamber", sessionId: "ses_oc", name: "oc" });
    const agy = core.registerAgent({ cwd: wtAgy, client: "agy", sessionId: "conv_agy", name: "agy" });
    core.claimScope({ agentId: agy.agent.agentId, paths: ["src/components"], reason: "UI redesign" });
    const locked = { filePath: join(wtMain, "src/components/Navbar.tsx") };

    // An object cwd (like OpenCode V2 ctx.worktree) falls back to the location directory and still blocks.
    const guard = createToolBeforeGuard(core, () => wtMain);
    expect(() =>
      guard({ tool: "edit", sessionID: "ses_oc", cwd: {} as unknown as string, input: locked }),
    ).toThrow(/chamber-bridge hard lock denied/i);

    // Internal failure: the write is allowed and logged, never blocked.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = createToolBeforeGuard(core, () => {
      throw new TypeError("boom");
    });
    expect(() => broken({ tool: "write", sessionID: "ses_oc", input: locked })).not.toThrow();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("lock check failed"), "boom");
    error.mockRestore();
  });

  it("delivers only actionable wake kinds via ctx.session.synthetic and enforces circuit breaker + SessionNotFound cleanup", async () => {
    const { core, wtMain, wtAgy } = setupCore(1);
    const oc = core.registerAgent({ cwd: wtMain, client: "openchamber", sessionId: "ses_oc", name: "oc" });
    const agy = core.registerAgent({ cwd: wtAgy, client: "agy", sessionId: "conv_agy", name: "agy" });

    const synthetic = vi.fn(async () => ({}));

    // Passive 'info' does not trigger synthetic
    core.postMessage({ fromAgentId: agy.agent.agentId, to: "oc", kind: "info", body: "FYI lint ok" });
    const r0 = await deliverPendingWakes(core, { synthetic });
    expect(r0.deliveredBatches).toBe(0);
    expect(synthetic).not.toHaveBeenCalled();

    // Actionable 'review_request' triggers synthetic once
    core.postMessage({ fromAgentId: agy.agent.agentId, to: "oc", kind: "review_request", body: "Review UI diff" });
    const r1 = await deliverPendingWakes(core, { synthetic });
    expect(r1.deliveredBatches).toBe(1);
    expect(synthetic).toHaveBeenCalledTimes(1);
    expect(synthetic).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionID: "ses_oc",
        id: expect.stringMatching(/^msg_chamberbridge_ses_oc_/),
        delivery: "queue",
        text: expect.stringContaining("Review UI diff"),
      }),
    );

    // Second wake hits circuit breaker (maxAutoWakes = 1)
    core.postMessage({ fromAgentId: agy.agent.agentId, to: "oc", kind: "question", body: "Ping?" });
    const r2 = await deliverPendingWakes(core, { synthetic });
    expect(r2.deliveredBatches).toBe(0);
    expect(r2.circuitBreakerBlockedAgents).toEqual([oc.agent.agentId]);

    // After human turn, SessionNotFoundError marks dead OpenChamber session offline cleanly
    core.recordHumanTurn(oc.agent.agentId);
    const notFoundSynthetic = vi.fn(async () => {
      throw { _tag: "Session.NotFoundError" };
    });
    const r3 = await deliverPendingWakes(core, { synthetic: notFoundSynthetic });
    expect(r3.expiredSessions).toEqual([oc.agent.agentId]);
    expect(core.getAgent(oc.agent.agentId)?.status).toBe("offline");
  });

  it("keeps delivering after a reload that sets up the new instance before disposing the old one", async () => {
    const { core, wtMain, wtAgy, dbPath } = setupCore();
    const oc = core.registerAgent({ cwd: wtMain, client: "openchamber", sessionId: "ses_oc", name: "oc" });
    const agy = core.registerAgent({ cwd: wtAgy, client: "agy", sessionId: "conv_agy", name: "agy" });
    const options = { CHAMBER_BRIDGE_DB: dbPath, CHAMBER_BRIDGE_POLL_INTERVAL_MS: "20" };

    const oldSynthetic = vi.fn(async () => ({}));
    const newSynthetic = vi.fn(async () => ({}));
    const teardownOld = await plugin.setup({ options, session: { synthetic: oldSynthetic } });
    const teardownNew = await plugin.setup({ options, session: { synthetic: newSynthetic } });
    teardownOld();

    core.postMessage({ fromAgentId: agy.agent.agentId, to: oc.agent.agentId, kind: "handover", body: "done" });
    await vi.waitFor(() => expect(newSynthetic).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(oldSynthetic).not.toHaveBeenCalled();
    teardownNew();
  });

  it("wires setup(ctx) hooks and cleans up properly on teardown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-oc-setup-"));
    const dbPath = join(dir, "bridge.db");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let registeredToolHook: ((e: ToolBeforeEvent) => Promise<void> | void) | undefined;
    let registeredChatHook: ((e: ChatMessageEvent) => Promise<void> | void) | undefined;

    const teardown = await plugin.setup({
      location: { directory: dir },
      options: { CHAMBER_BRIDGE_DB: dbPath, CHAMBER_BRIDGE_POLL_INTERVAL_MS: "60000" },
      session: { synthetic: async () => ({}) },
      tool: {
        hook(_name, fn) {
          registeredToolHook = fn;
        },
      },
      chat: {
        hook(_name, fn) {
          registeredChatHook = fn;
        },
      },
    });

    expect(registeredToolHook).toBeTypeOf("function");
    expect(registeredChatHook).toBeTypeOf("function");
    teardown();
  });
});
