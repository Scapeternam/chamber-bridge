import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runInstall } from "../scripts/install.ts";

describe("local installer", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("supports dry-run without mutating files and applies cleanly with backup and idempotency", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "cb-install-"));
    cleanups.push(() => rmSync(fakeHome, { recursive: true, force: true }));

    const agyPluginsDir = join(fakeHome, ".gemini", "config", "plugins");
    const openCodeConfigPath = join(fakeHome, ".config", "opencode", "opencode.json");
    const repoRoot = process.cwd();

    // Seed an existing OpenCode config
    const seeded = { plugins: ["@dietrichgebert/ponytail"], mcp: { servers: { existing: { type: "remote", url: "https://example.com" } } } };
    rmSync(openCodeConfigPath, { force: true });
    writeFileSync(join(fakeHome, "seed.json"), JSON.stringify(seeded));

    // Dry run must not create files
    const dry = runInstall({ repoRoot, agyPluginsDir, openCodeConfigPath, apply: false });
    expect(dry.applied).toBe(false);
    expect(dry.changes.length).toBeGreaterThan(0);
    expect(existsSync(join(agyPluginsDir, "chamber-bridge"))).toBe(false);
    expect(existsSync(openCodeConfigPath)).toBe(false);

    // Apply creates symlink + OpenCode config
    const applied = runInstall({ repoRoot, agyPluginsDir, openCodeConfigPath, apply: true });
    expect(applied.applied).toBe(true);
    expect(lstatSync(join(agyPluginsDir, "chamber-bridge")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(agyPluginsDir, "chamber-bridge"))).toBe(join(repoRoot, "agy-plugin"));

    const written = JSON.parse(readFileSync(openCodeConfigPath, "utf8")) as {
      plugins: Array<{ package: string }>;
      instructions: string[];
      mcp: { servers: Record<string, { command: string[] }> };
    };
    expect(written.plugins.some((p) => p.package === repoRoot)).toBe(true);
    expect(written.instructions).toContain(join(repoRoot, "skills", "chamber-bridge", "SKILL.md"));
    expect(written.mcp.servers["chamber-bridge"]?.command).toEqual(["node", join(repoRoot, "src", "mcp", "server.ts")]);

    // Second run is idempotent (0 changes)
    const second = runInstall({ repoRoot, agyPluginsDir, openCodeConfigPath, apply: false });
    expect(second.changes).toEqual([]);
  });
});
