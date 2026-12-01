#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { readConfig, type BridgeConfig } from "../config.ts";
import { BridgeCore, formatConflictReason, formatPeerMessages } from "../core/bridge.ts";

export interface AgyHookInput {
  conversationId?: string;
  workspacePaths?: string[];
  cwd?: string;
  hookEventName?: string;
  lastUserInput?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

export type AgyHookMode = "session-start" | "pre-tool-use" | "pre-invocation";

export interface AgyHookOutput {
  decision?: "allow" | "deny" | "ask" | "force_ask" | "continue";
  reason?: string;
  injectSteps?: Array<{
    systemMessage?: {
      systemMessage: string;
      metadata?: Record<string, unknown>;
    };
  }>;
}

function resolveHookCwd(payload: AgyHookInput): string | null {
  const candidate = payload.cwd?.trim() || payload.workspacePaths?.[0]?.trim();
  return candidate || null;
}

export function handleAgyHook(mode: AgyHookMode, payload: AgyHookInput, core: BridgeCore): AgyHookOutput {
  const cwd = resolveHookCwd(payload);
  const conversationId = payload.conversationId?.trim() || null;

  if (mode === "pre-tool-use") {
    if (!cwd || !payload.toolCall?.name) {
      return { decision: "allow" };
    }
    const result = core.evaluateToolWrite({
      cwd,
      toolName: payload.toolCall.name,
      toolArgs: payload.toolCall.args ?? {},
      callerClient: "agy",
      callerSessionId: conversationId,
      callerAgentId: conversationId ? `agy:${conversationId}` : null,
    });
    if (!result.allowed) {
      return {
        decision: "deny",
        reason: formatConflictReason(result.conflicts),
      };
    }
    return { decision: "allow" };
  }

  if (!cwd || !conversationId) {
    return {};
  }

  const agentId = `agy:${conversationId}`;

  if (mode === "session-start") {
    const reg = core.registerAgent({
      cwd,
      client: "agy",
      agentId,
      sessionId: conversationId,
    });
    // Stay completely silent when working solo!
    if (reg.activePeers.length === 0) {
      return {};
    }
    const peerSummary = reg.activePeers
      .map((p) => `${p.name} (${p.client}, branch=${p.branch ?? "detached"}, wt=${p.worktreePath})`)
      .join("; ");
    const lines = [
      `chamber-bridge active for this project (your agent_id=${reg.agent.agentId}, branch=${reg.project.branch ?? "detached"}).`,
      `Active peers: ${peerSummary}.`,
      ...(reg.sameWorktreeWarning ? [reg.sameWorktreeWarning] : []),
      "Before editing shared files, check locks / call claim_scope with your agent_id, and check read_inbox for handovers.",
    ];
    return {
      injectSteps: [{ systemMessage: { systemMessage: lines.join("\n") } }],
    };
  }

  if (mode === "pre-invocation") {
    // Ensure session is registered if peers exist or already known
    const existing = core.getAgent(agentId);
    if (!existing) {
      const listed = core.listAgents(cwd, false);
      const hasActivePeers = listed.agents.some((a) => a.status === "active" && a.agentId !== agentId);
      if (!hasActivePeers) {
        return {};
      }
      core.registerAgent({
        cwd,
        client: "agy",
        agentId,
        sessionId: conversationId,
      });
    } else {
      core.recordHumanTurn(agentId);
    }

    const undelivered = core.claimUndeliveredForAgyTurn(agentId, 10);
    if (undelivered.length === 0) {
      return {};
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `chamber-bridge inbox (agent_id=${agentId}):\n\n${formatPeerMessages(undelivered)}`,
          },
        },
      ],
    };
  }

  return {};
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runHookCli(modeArg: string | undefined, config?: BridgeConfig): Promise<void> {
  const mode: AgyHookMode =
    modeArg === "session-start" || modeArg === "pre-tool-use" || modeArg === "pre-invocation"
      ? modeArg
      : "pre-tool-use";

  let payload: AgyHookInput = {};
  try {
    const raw = (await readStdinText()).trim();
    if (raw) {
      payload = JSON.parse(raw) as AgyHookInput;
    }
  } catch (error) {
    console.error("chamber-bridge hook: invalid stdin JSON:", error instanceof Error ? error.message : String(error));
    process.stdout.write(JSON.stringify(mode === "pre-tool-use" ? { decision: "allow" } : {}));
    return;
  }

  const core = new BridgeCore({ config: config ?? readConfig(process.env) });
  try {
    const output = handleAgyHook(mode, payload, core);
    process.stdout.write(JSON.stringify(output));
  } finally {
    core.close();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runHookCli(process.argv[2]).catch((error: unknown) => {
    console.error("chamber-bridge hook failed:", error instanceof Error ? error.message : String(error));
    const fallback = process.argv[2] === "pre-tool-use" ? { decision: "allow" } : {};
    process.stdout.write(JSON.stringify(fallback));
    process.exit(0);
  });
}
