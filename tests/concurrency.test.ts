import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const WORKER_SCRIPT = `
import { BridgeCore } from "./src/core/bridge.ts";
const [dbPath, cwd, client, name] = process.argv.slice(1);
const core = new BridgeCore({
  config: { dbPath, defaultTtlMs: 60000, maxAutoWakes: 5, pollIntervalMs: 1000 },
  resolveProject: () => ({ projectId: "/shared/.git", worktreePath: cwd, branch: name, isGitRepo: true }),
});
try {
  const reg = core.registerAgent({ cwd, client, name });
  core.claimScope({ agentId: reg.agent.agentId, paths: ["src/shared/config.ts"], reason: "race by " + name });
  console.log(JSON.stringify({ ok: true, name }));
} catch (err) {
  console.log(JSON.stringify({ ok: false, name, code: err?.code ?? "unknown", message: err?.message ?? String(err) }));
} finally {
  core.close();
}
`;

function runWorker(args: string[]): Promise<{ ok: boolean; name: string; code?: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", WORKER_SCRIPT, ...args], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Worker exited ${code}: ${err}`));
        return;
      }
      resolve(JSON.parse(out.trim()));
    });
  });
}

describe("multi-process SQLite WAL concurrency", () => {
  it("serializes two separate Node processes racing to claim the same scope so exactly one wins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-race-"));
    const dbPath = join(dir, "bridge.db");
    try {
      const results = await Promise.all([
        runWorker([dbPath, join(dir, "wt-a"), "openchamber", "oc-worker"]),
        runWorker([dbPath, join(dir, "wt-b"), "agy", "agy-worker"]),
      ]);

      const winners = results.filter((r) => r.ok);
      const losers = results.filter((r) => !r.ok);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0]?.code).toBe("lock_conflict");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
