import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  extractEditedPaths,
  normalizeScopePath,
  pathsOverlap,
  toRepoRelativePath,
} from "../src/core/paths.ts";

describe("paths", () => {
  it("normalizes relative repo paths cleanly", () => {
    expect(normalizeScopePath("./src/api/")).toBe("src/api");
    expect(normalizeScopePath("src\\api\\users.ts")).toBe("src/api/users.ts");
    expect(normalizeScopePath(".")).toBe(".");
    expect(normalizeScopePath("./")).toBe(".");
  });

  it("rejects paths escaping the repository root", () => {
    expect(() => normalizeScopePath("../secret.txt")).toThrow(/escapes/i);
    expect(() => normalizeScopePath("src/../../outside")).toThrow(/escapes/i);
  });

  it("checks bidirectional directory/file overlap without false positives on sibling prefixes", () => {
    expect(pathsOverlap("src/api", "src/api/users.ts")).toBe(true);
    expect(pathsOverlap("src/api/users.ts", "src/api")).toBe(true);
    expect(pathsOverlap("src/api", "src/api")).toBe(true);
    expect(pathsOverlap(".", "src/api/users.ts")).toBe(true);
    expect(pathsOverlap("src/api/users.ts", ".")).toBe(true);

    expect(pathsOverlap("src/api", "src/api-v2")).toBe(false);
    expect(pathsOverlap("src/api", "src/api-v2/users.ts")).toBe(false);
    expect(pathsOverlap("src/front", "src/back")).toBe(false);
  });

  it("converts absolute paths inside worktree (including not-yet-created files) and ignores outside paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-paths-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "existing.ts"), "export {};\n");
      expect(toRepoRelativePath(join(dir, "src", "existing.ts"), dir)).toBe("src/existing.ts");
      expect(toRepoRelativePath(join(dir, "src", "new-dir", "new-file.ts"), dir)).toBe("src/new-dir/new-file.ts");
      expect(toRepoRelativePath("/tmp/some-other-file.txt", dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts edited paths from both agy and OpenCode write tools, ignoring read-only tools", () => {
    expect(extractEditedPaths("read_file", { Path: "/repo/src/a.ts" })).toEqual([]);
    expect(extractEditedPaths("grep", { path: "src" })).toEqual([]);

    expect(extractEditedPaths("edit_file", { Path: "/repo/src/a.ts" })).toEqual(["/repo/src/a.ts"]);
    expect(extractEditedPaths("write_file", { Path: "/repo/src/b.ts" })).toEqual(["/repo/src/b.ts"]);
    expect(extractEditedPaths("edit", { filePath: "src/c.ts" })).toEqual(["src/c.ts"]);
    expect(
      extractEditedPaths("multiedit", {
        edits: [{ filePath: "src/a.ts" }, { filePath: "src/b.ts" }],
      }),
    ).toEqual(["src/a.ts", "src/b.ts"]);
    expect(
      extractEditedPaths("apply_patch", {
        patchText: [
          "*** Begin Patch",
          "*** Update File: src/server.ts",
          "*** Add File: src/new.ts",
          "*** Move to: src/renamed.ts",
          "*** End Patch",
        ].join("\n"),
      }),
    ).toEqual(["src/server.ts", "src/new.ts", "src/renamed.ts"]);
  });
});
