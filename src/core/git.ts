import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { resolveCanonicalPath } from "./paths.ts";
import type { ProjectContext } from "./types.ts";

/**
 * Read-only Git project & worktree resolver.
 * Never mutates Git state. Two worktrees of the same repository share the exact same
 * `projectId` (canonical git-common-dir), while retaining distinct `worktreePath` and `branch`.
 */
export function resolveProjectContext(cwd: string): ProjectContext {
  const canonicalCwd = resolveCanonicalPath(cwd);
  try {
    const raw = execFileSync(
      "git",
      ["rev-parse", "--git-common-dir", "--show-toplevel", "--abbrev-ref", "HEAD"],
      {
        cwd: canonicalCwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const lines = raw.trim().split(/\r?\n/);
    const rawCommonDir = lines[0]?.trim();
    const rawTopLevel = lines[1]?.trim();
    const rawBranch = lines[2]?.trim();

    if (!rawCommonDir || !rawTopLevel) {
      return {
        projectId: canonicalCwd,
        worktreePath: canonicalCwd,
        branch: null,
        isGitRepo: false,
      };
    }

    const commonDir = resolveCanonicalPath(resolve(canonicalCwd, rawCommonDir));
    const worktreePath = resolveCanonicalPath(resolve(canonicalCwd, rawTopLevel));
    const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;

    return {
      projectId: commonDir,
      worktreePath,
      branch,
      isGitRepo: true,
    };
  } catch {
    // Also handle fresh git repo with no commits yet (`HEAD` fails on --abbrev-ref HEAD)
    try {
      const raw = execFileSync(
        "git",
        ["rev-parse", "--git-common-dir", "--show-toplevel"],
        {
          cwd: canonicalCwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const lines = raw.trim().split(/\r?\n/);
      const rawCommonDir = lines[0]?.trim();
      const rawTopLevel = lines[1]?.trim();
      if (rawCommonDir && rawTopLevel) {
        let branch: string | null = null;
        try {
          branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], {
            cwd: canonicalCwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }).trim() || null;
        } catch {
          branch = null;
        }
        return {
          projectId: resolveCanonicalPath(resolve(canonicalCwd, rawCommonDir)),
          worktreePath: resolveCanonicalPath(resolve(canonicalCwd, rawTopLevel)),
          branch,
          isGitRepo: true,
        };
      }
    } catch {
      // Not a git repository
    }
    return {
      projectId: canonicalCwd,
      worktreePath: canonicalCwd,
      branch: null,
      isGitRepo: false,
    };
  }
}
