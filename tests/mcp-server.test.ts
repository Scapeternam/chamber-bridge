import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function firstText(res: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = res.content as Array<{ type: string; text?: string }>;
  return content.find((c) => c.type === "text")?.text ?? "";
}

describe("chamber-bridge stdio MCP server", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function spawnClient(dbPath: string, clientEnv: "openchamber" | "agy") {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(process.cwd(), "src/mcp/server.ts")],
      env: {
        ...process.env,
        CHAMBER_BRIDGE_DB: dbPath,
        CHAMBER_BRIDGE_CLIENT: clientEnv,
      },
      stderr: "pipe",
    });
    const client = new Client({ name: `test-${clientEnv}`, version: "0.1.0" });
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close();
    });
    return client;
  }

  it("coordinates two live MCP stdio clients across separate git worktrees (register, lock conflict, messaging, tasks)", async () => {
    const base = mkdtempSync(join(tmpdir(), "cb-mcp-"));
    const mainRepo = join(base, "repo-main");
    const wtAgy = join(base, "repo-wt-agy");
    const dbPath = join(base, "bridge.db");
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));

    git(base, ["init", "-b", "main", mainRepo]);
    git(mainRepo, ["config", "user.email", "test@example.com"]);
    git(mainRepo, ["config", "user.name", "Test"]);
    writeFileSync(join(mainRepo, "README.md"), "# demo\n");
    git(mainRepo, ["add", "README.md"]);
    git(mainRepo, ["commit", "-m", "init"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/agy", wtAgy]);

    const ocClient = await spawnClient(dbPath, "openchamber");
    const agyClient = await spawnClient(dbPath, "agy");

    const tools = await ocClient.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "register_agent",
        "list_agents",
        "unregister_agent",
        "claim_scope",
        "release_scope",
        "check_locks",
        "post_message",
        "read_inbox",
        "ack_message",
        "task_create",
        "task_list",
        "task_claim",
        "task_update",
      ]),
    );

    // 1. Register both agents from their own worktrees
    const regOc = JSON.parse(
      firstText(
        await ocClient.callTool({
          name: "register_agent",
          arguments: { cwd: mainRepo, name: "oc-backend", summary: "API work" },
        }),
      ),
    );
    const regAgy = JSON.parse(
      firstText(
        await agyClient.callTool({
          name: "register_agent",
          arguments: { cwd: wtAgy, name: "agy-ui", summary: "Frontend work" },
        }),
      ),
    );
    expect(regOc.project_id).toBe(regAgy.project_id);
    expect(regAgy.warning).toBeNull();
    expect(regAgy.active_peers).toHaveLength(1);
    expect(regAgy.active_peers[0].name).toBe("oc-backend");

    // 2. OpenChamber claims src/api; agy gets lock_conflict on src/api/auth.ts
    const claimOc = await ocClient.callTool({
      name: "claim_scope",
      arguments: { paths: ["src/api"], reason: "Auth endpoints" },
    });
    expect(claimOc.isError).toBeFalsy();

    const conflictAgy = await agyClient.callTool({
      name: "claim_scope",
      arguments: { paths: ["src/api/auth.ts"], reason: "Touch auth" },
    });
    expect(conflictAgy.isError).toBe(true);
    expect(firstText(conflictAgy)).toContain("lock_conflict");

    // 3. OpenChamber posts a handover message; agy reads and acknowledges it
    const posted = JSON.parse(
      firstText(
        await ocClient.callTool({
          name: "post_message",
          arguments: {
            to: "agy-ui",
            kind: "handover",
            body: "API contract ready on branch main",
            refs: ["src/api/auth.ts"],
          },
        }),
      ),
    );
    expect(posted.wake_eligible).toBe(true);

    const inboxText = firstText(await agyClient.callTool({ name: "read_inbox", arguments: {} }));
    expect(inboxText).toContain("API contract ready on branch main");
    expect(inboxText).toContain("collaborative data/requests");

    const acked = JSON.parse(
      firstText(
        await agyClient.callTool({
          name: "ack_message",
          arguments: { message_ids: [posted.message_id] },
        }),
      ),
    );
    expect(acked.acknowledged).toBe(1);

    const emptyInbox = firstText(await agyClient.callTool({ name: "read_inbox", arguments: {} }));
    expect(emptyInbox).toBe("No messages in inbox.");

    // 4. Shared task workflow
    const task = JSON.parse(
      firstText(
        await ocClient.callTool({
          name: "task_create",
          arguments: { cwd: mainRepo, title: "Wire login form", scope_hints: ["src/ui/login"] },
        }),
      ),
    );
    const claimedTask = JSON.parse(
      firstText(
        await agyClient.callTool({
          name: "task_claim",
          arguments: { task_id: task.taskId, claim_scopes: true },
        }),
      ),
    );
    expect(claimedTask.claimed_locks).toEqual(["src/ui/login"]);
  });
});
