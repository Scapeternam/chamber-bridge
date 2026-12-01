#!/usr/bin/env node
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface InstallOptions {
  repoRoot: string;
  agyPluginsDir: string;
  openCodeConfigPath: string;
  apply: boolean;
}

export interface InstallSummary {
  applied: boolean;
  agyPluginLink: string;
  agyPluginTarget: string;
  openCodeConfigPath: string;
  openCodeBackupPath: string | null;
  changes: string[];
}

export function buildOpenCodeEntries(repoRoot: string) {
  return {
    pluginEntry: {
      package: repoRoot,
      options: {},
    },
    instructionPath: join(repoRoot, "skills", "chamber-bridge", "SKILL.md"),
    mcpServerEntry: {
      type: "local",
      command: ["node", join(repoRoot, "src", "mcp", "server.ts")],
      environment: {
        CHAMBER_BRIDGE_CLIENT: "openchamber",
      },
    },
  };
}

export function mergeOpenCodeConfig(
  current: Record<string, unknown>,
  repoRoot: string,
): { updated: Record<string, unknown>; changes: string[] } {
  const { pluginEntry, instructionPath, mcpServerEntry } = buildOpenCodeEntries(repoRoot);
  const updated: Record<string, unknown> = structuredClone(current);
  const changes: string[] = [];

  // 1. plugins
  const plugins = Array.isArray(updated.plugins) ? [...updated.plugins] : [];
  const hasPlugin = plugins.some(
    (item) =>
      item === repoRoot ||
      (typeof item === "object" && item !== null && (item as { package?: unknown }).package === repoRoot),
  );
  if (!hasPlugin) {
    plugins.push(pluginEntry);
    updated.plugins = plugins;
    changes.push(`Add OpenCode plugin package "${repoRoot}"`);
  }

  // 2. instructions (shared skill)
  const instructions = Array.isArray(updated.instructions) ? [...updated.instructions] : [];
  if (!instructions.includes(instructionPath)) {
    instructions.push(instructionPath);
    updated.instructions = instructions;
    changes.push(`Add OpenCode instruction "${instructionPath}"`);
  }

  // 3. mcp.servers.chamber-bridge
  const mcp =
    typeof updated.mcp === "object" && updated.mcp !== null ? { ...(updated.mcp as Record<string, unknown>) } : {};
  const servers =
    typeof mcp.servers === "object" && mcp.servers !== null
      ? { ...(mcp.servers as Record<string, unknown>) }
      : {};
  const existingServer = servers["chamber-bridge"];
  if (JSON.stringify(existingServer) !== JSON.stringify(mcpServerEntry)) {
    servers["chamber-bridge"] = mcpServerEntry;
    mcp.servers = servers;
    updated.mcp = mcp;
    changes.push(`Configure OpenCode MCP server "chamber-bridge" -> ${mcpServerEntry.command.join(" ")}`);
  }

  return { updated, changes };
}

export function runInstall(options: InstallOptions): InstallSummary {
  const repoRoot = resolve(options.repoRoot);
  const agyPluginTarget = join(repoRoot, "agy-plugin");
  const agyPluginLink = join(options.agyPluginsDir, "chamber-bridge");
  const changes: string[] = [];

  // Check agy plugin symlink
  let needSymlink = true;
  if (existsSync(agyPluginLink)) {
    try {
      const stat = lstatSync(agyPluginLink);
      if (stat.isSymbolicLink() && resolve(readlinkSync(agyPluginLink)) === agyPluginTarget) {
        needSymlink = false;
      }
    } catch {
      // fall through
    }
  }
  if (needSymlink) {
    changes.push(`Link agy plugin "${agyPluginLink}" -> "${agyPluginTarget}"`);
  }

  // Check OpenCode config merge
  const currentOpenCode: Record<string, unknown> = existsSync(options.openCodeConfigPath)
    ? (JSON.parse(readFileSync(options.openCodeConfigPath, "utf8")) as Record<string, unknown>)
    : {};
  const merged = mergeOpenCodeConfig(currentOpenCode, repoRoot);
  changes.push(...merged.changes);

  let openCodeBackupPath: string | null = null;

  if (options.apply) {
    // Refresh agy-plugin config files with exact repoRoot paths
    writeFileSync(
      join(agyPluginTarget, "mcp_config.json"),
      JSON.stringify(
        {
          mcpServers: {
            "chamber-bridge": {
              command: "node",
              args: [join(repoRoot, "src", "mcp", "server.ts")],
              env: { CHAMBER_BRIDGE_CLIENT: "agy" },
            },
          },
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(
      join(agyPluginTarget, "hooks.json"),
      JSON.stringify(
        {
          "chamber-bridge": {
            SessionStart: [
              {
                type: "command",
                command: `node ${join(repoRoot, "src", "agy", "hook-runner.ts")} session-start`,
                timeout: 10,
              },
            ],
            PreToolUse: [
              {
                matcher:
                  "write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file|delete_file|notebook_edit",
                hooks: [
                  {
                    type: "command",
                    command: `node ${join(repoRoot, "src", "agy", "hook-runner.ts")} pre-tool-use`,
                    timeout: 10,
                  },
                ],
              },
            ],
            PreInvocation: [
              {
                type: "command",
                command: `node ${join(repoRoot, "src", "agy", "hook-runner.ts")} pre-invocation`,
                timeout: 10,
              },
            ],
          },
        },
        null,
        2,
      ) + "\n",
    );

    if (needSymlink) {
      mkdirSync(options.agyPluginsDir, { recursive: true });
      if (existsSync(agyPluginLink)) {
        unlinkSync(agyPluginLink);
      }
      symlinkSync(agyPluginTarget, agyPluginLink, "dir");
    }

    if (merged.changes.length > 0) {
      mkdirSync(dirname(options.openCodeConfigPath), { recursive: true });
      if (existsSync(options.openCodeConfigPath)) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        openCodeBackupPath = `${options.openCodeConfigPath}.bak.${stamp}`;
        copyFileSync(options.openCodeConfigPath, openCodeBackupPath);
      }
      writeFileSync(options.openCodeConfigPath, JSON.stringify(merged.updated, null, 2) + "\n");
    }
  }

  return {
    applied: options.apply,
    agyPluginLink,
    agyPluginTarget,
    openCodeConfigPath: options.openCodeConfigPath,
    openCodeBackupPath,
    changes,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const apply = process.argv.includes("--apply");
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "..");
  const summary = runInstall({
    repoRoot,
    agyPluginsDir: join(homedir(), ".gemini", "config", "plugins"),
    openCodeConfigPath: join(homedir(), ".config", "opencode", "opencode.json"),
    apply,
  });

  console.log(apply ? "chamber-bridge installation applied:" : "chamber-bridge installation DRY RUN (pass --apply to execute):");
  if (summary.changes.length === 0) {
    console.log("  No changes needed — already installed.");
  } else {
    for (const change of summary.changes) console.log(`  - ${change}`);
  }
  if (summary.openCodeBackupPath) {
    console.log(`  Backup saved to: ${summary.openCodeBackupPath}`);
  }
}
