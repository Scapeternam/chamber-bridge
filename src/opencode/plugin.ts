import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readConfig } from "../config.ts";
import { BridgeCore, formatConflictReason, formatPeerMessages } from "../core/bridge.ts";

/** Plugin stderr does not reach OpenCode's log, so failures also go next to the database. */
function logPluginError(dbPath: string, what: string, error: unknown): void {
  const message = error instanceof Error ? error.message : typeof error === "object" ? JSON.stringify(error) : String(error);
  console.error(`chamber-bridge: ${what}:`, message);
  try {
    appendFileSync(join(dirname(dbPath), "opencode-plugin.log"), `${new Date().toISOString()} ${what}: ${message}\n`);
  } catch {
    // Logging must never break the plugin.
  }
}

export interface ToolBeforeEvent {
  tool: string;
  sessionID?: string;
  callID?: string;
  cwd?: string;
  input?: Record<string, unknown>;
  args?: Record<string, unknown>;
}

export interface ChatMessageEvent {
  sessionID?: string;
  role?: string;
  synthetic?: boolean;
}

/** Minimal structural surface of OpenCode v2 plugin context (no runtime dependency needed). */
export interface OpenCodePluginContext {
  options?: Record<string, unknown>;
  /** V2: the plugin instance location. (ctx.worktree is the worktree API, not a path.) */
  location?: { directory?: unknown };
  session?: {
    synthetic(input: {
      sessionID: string;
      id: string;
      text: string;
      description: string;
      delivery: "queue";
    }): Promise<unknown>;
  };
  tool?: {
    hook?(eventName: "execute.before", handler: (event: ToolBeforeEvent) => Promise<void> | void): Promise<void> | void;
  };
  chat?: {
    hook?(eventName: "message", handler: (event: ChatMessageEvent) => Promise<void> | void): Promise<void> | void;
  };
}

const LOOP_OWNER = Symbol.for("chamber-bridge.opencode-delivery-loop");

const isSessionNotFound = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  /^Session\.?NotFoundError$/.test(String((error as { _tag?: unknown })._tag));

const stringOptions = (options: Record<string, unknown> | undefined): Record<string, string> =>
  options
    ? Object.fromEntries(Object.entries(options).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : {};

const asPath = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

export function createToolBeforeGuard(core: BridgeCore, fallbackCwd: () => string) {
  return (event: ToolBeforeEvent): void => {
    const toolName = event.tool;
    if (!toolName) return;
    let result: ReturnType<BridgeCore["evaluateToolWrite"]>;
    try {
      result = core.evaluateToolWrite({
        cwd: asPath(event.cwd) ?? fallbackCwd(),
        toolName,
        toolArgs: event.input ?? event.args ?? {},
        callerClient: "openchamber",
        callerSessionId: event.sessionID ?? null,
      });
    } catch (error) {
      // Default-open: a bug in the lock check must not block every write in every session.
      console.error("chamber-bridge: lock check failed, write allowed:", error instanceof Error ? error.message : String(error));
      return;
    }
    if (!result.allowed) {
      throw new Error(formatConflictReason(result.conflicts));
    }
  };
}

export interface DeliveryReport {
  deliveredBatches: number;
  expiredSessions: string[];
  circuitBreakerBlockedAgents: string[];
}

export async function deliverPendingWakes(
  core: BridgeCore,
  session: NonNullable<OpenCodePluginContext["session"]>,
  warnedCircuitAgents: Set<string> = new Set(),
): Promise<DeliveryReport> {
  const { batches, circuitBreakerBlockedAgents } = core.claimOpenChamberWakeBatches();
  let deliveredBatches = 0;
  const expiredSessions: string[] = [];

  for (const blockedAgent of circuitBreakerBlockedAgents) {
    if (!warnedCircuitAgents.has(blockedAgent)) {
      warnedCircuitAgents.add(blockedAgent);
      console.error(
        `chamber-bridge: auto-wake circuit breaker reached for ${blockedAgent} (max=${core.maxAutoWakes}); waiting for a human turn.`,
      );
    }
  }

  for (const batch of batches) {
    const sessionID = batch.agent.sessionId;
    if (!sessionID) continue;
    const messageIds = batch.messages.map((m) => m.messageId);
    // OpenCode rejects synthetic ids that do not start with "msg_". The session is part of the id
    // because a broadcast message wakes several sessions.
    const batchId = `msg_chamberbridge_${sessionID}_${messageIds[0]!.replace(/^msg_/, "")}`;
    const kinds = [...new Set(batch.messages.map((m) => m.kind))].join(", ");
    const description = `chamber-bridge peer ${kinds} (${batch.messages.length} msg)`;

    try {
      await session.synthetic({
        sessionID,
        id: batchId,
        text: formatPeerMessages(batch.messages),
        description,
        delivery: "queue",
      });
      deliveredBatches += 1;
      warnedCircuitAgents.delete(batch.agent.agentId);
    } catch (error) {
      if (isSessionNotFound(error)) {
        expiredSessions.push(batch.agent.agentId);
        try {
          core.unregisterAgent(batch.agent.agentId);
        } catch {
          // Ignore if already removed
        }
      } else {
        core.revertWakeDelivery(batch.agent.agentId, messageIds);
        logPluginError(core.dbPath, `failed to deliver wake batch to ${sessionID}`, error);
      }
    }
  }

  return { deliveredBatches, expiredSessions, circuitBreakerBlockedAgents };
}

export default {
  id: "chamber-bridge",
  async setup(ctx: OpenCodePluginContext) {
    const config = readConfig({ ...process.env, ...stringOptions(ctx.options) });
    const core = new BridgeCore({ config });
    const fallbackCwd = () => asPath(ctx.location?.directory) ?? process.cwd();

    if (ctx.tool?.hook) {
      await ctx.tool.hook("execute.before", createToolBeforeGuard(core, fallbackCwd));
    }

    if (ctx.chat?.hook) {
      await ctx.chat.hook("message", (event) => {
        if (event.sessionID && !event.synthetic && (!event.role || event.role === "user")) {
          const found = core.findAgentBySession("openchamber", event.sessionID);
          if (found) core.recordHumanTurn(found.agentId);
        }
      });
    }

    // One delivery loop per server process. Every instance ticks and the first free one takes
    // ownership: OpenCode loads the new instance before disposing the old one on reload, so a
    // setup-time-only check left no loop at all once the old owner was disposed.
    const registry = globalThis as unknown as Record<symbol, symbol | undefined>;
    const me = Symbol("chamber-bridge.instance");
    let timer: ReturnType<typeof setInterval> | null = null;

    if (ctx.session) {
      const session = ctx.session;
      const warnedCircuitAgents = new Set<string>();
      const tick = () => {
        registry[LOOP_OWNER] ??= me;
        if (registry[LOOP_OWNER] !== me) return;
        deliverPendingWakes(core, session, warnedCircuitAgents).catch((error: unknown) => {
          logPluginError(core.dbPath, "delivery tick failed", error);
        });
      };
      tick();
      timer = setInterval(tick, core.pollIntervalMs);
      timer.unref?.();
    }

    return () => {
      if (timer) clearInterval(timer);
      if (registry[LOOP_OWNER] === me) delete registry[LOOP_OWNER];
      core.close();
    };
  },
};
