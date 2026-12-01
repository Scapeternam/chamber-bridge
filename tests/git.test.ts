import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveProjectContext } from "../src/core/git.ts";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

describe("resolveProjectContext", () => {
  it("maps two git worktrees of the same repo to the exact same projectId while distinguishing worktreePath and branch", () => {
    const base = mkdtempSync(join(tmpdir(), "cb-git-"));
    const mainRepo = join(base, "repo-main");
    const wtAgy = join(base, "repo-wt-agy");
    try {
      git(base, ["init", "-b", "main", mainRepo]);
      git(mainRepo, ["config", "user.email", "test@example.com"]);
      git(mainRepo, ["config", "user.name", "Test"]);
      writeFileSync(join(mainRepo, "README.md"), "# test\n");
      git(mainRepo, ["add", "README.md"]);
      git(mainRepo, ["commit", "-m", "init"]);
      git(mainRepo, ["worktree", "add", "-b", "feat/agy-ui", wtAgy]);

      const ctxMain = resolveProjectContext(mainRepo);
      const ctxWt = resolveProjectContext(wtAgy);

      expect(ctxMain.isGitRepo).toBe(true);
      expect(ctxWt.isGitRepo).toBe(true);
      expect(ctxMain.projectId).toBe(ctxWt.projectId);
      expect(ctxMain.worktreePath).toBe(realpathSync(mainRepo));
      expect(ctxWt.worktreePath).toBe(realpathSync(wtAgy));
      expect(ctxMain.branch).toBe("main");
      expect(ctxWt.branch).toBe("feat/agy-ui");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("handles a non-git directory cleanly as fallback", () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-nongit-"));
    try {
      const ctx = resolveProjectContext(dir);
      expect(ctx.isGitRepo).toBe(false);
      expect(ctx.projectId).toBe(realpathSync(dir));
      expect(ctx.worktreePath).toBe(realpathSync(dir));
      expect(ctx.branch).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
