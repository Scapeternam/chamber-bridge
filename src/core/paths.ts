import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { BridgeError } from "./errors.ts";

/**
 * Resolves symlinks on the longest existing ancestor of a path (handles macOS /var -> /private/var
 * even for files that do not exist yet, e.g. write_file creating a new file).
 */
export function resolveCanonicalPath(targetPath: string): string {
  const absolute = resolve(targetPath);
  if (existsSync(absolute)) {
    return realpathSync(absolute);
  }
  const missingSegments: string[] = [];
  let cursor = absolute;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(cursor.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return join(realBase, ...missingSegments);
}

function normalizeRelativePosix(input: string): string {
  const slashes = input.replaceAll("\\", "/").trim();
  if (slashes === "" || slashes === "." || slashes === "./" || slashes === "/") {
    return ".";
  }
  const normalized = posix.normalize(slashes).replace(/^\.\//, "").replace(/\/+$/, "");
  if (normalized === "" || normalized === ".") return ".";
  if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    throw new BridgeError("invalid_path", `Scope path escapes repository root: ${input}`);
  }
  return normalized;
}

/**
 * Normalizes a scope path for claim_scope / check_locks / task scope_hints.
 * Accepts repo-relative paths (e.g. "src/api/", "./README.md", ".") or absolute paths inside worktreePath.
 */
export function normalizeScopePath(rawPath: string, worktreePath?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new BridgeError("invalid_path", "Scope path must not be empty.");
  }
  if (isAbsolute(trimmed)) {
    if (!worktreePath) {
      throw new BridgeError("invalid_path", `Absolute path requires a worktree context: ${rawPath}`);
    }
    const rel = toRepoRelativePath(trimmed, worktreePath);
    if (rel === null) {
      throw new BridgeError("invalid_path", `Path is outside repository worktree (${worktreePath}): ${rawPath}`);
    }
    return rel;
  }
  return normalizeRelativePosix(trimmed);
}

/**
 * Converts a file path (absolute or relative to cwd/worktree) to a normalized repo-relative POSIX path.
 * Returns null when the path points outside the worktree (e.g. /tmp, artifacts, global config).
 */
export function toRepoRelativePath(rawPath: string, worktreePath: string, cwd: string = worktreePath): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const realWorktree = resolveCanonicalPath(worktreePath);
  const candidate = isAbsolute(trimmed) ? resolveCanonicalPath(trimmed) : resolveCanonicalPath(resolve(cwd, trimmed));
  const rel = relative(realWorktree, candidate);
  if (rel === "") return ".";
  const posixRel = rel.split(sep).join("/");
  if (posixRel === ".." || posixRel.startsWith("../") || isAbsolute(posixRel)) {
    return null;
  }
  return normalizeRelativePosix(posixRel);
}

/**
 * Bidirectional directory/file overlap test on normalized repo-relative POSIX paths.
 * "." overlaps everything. "src/api" overlaps "src/api/users.ts" and vice versa,
 * while "src/api" does NOT overlap "src/api-v2".
 */
export function pathsOverlap(a: string, b: string): boolean {
  if (a === "." || b === ".") return true;
  if (a === b) return true;
  return b.startsWith(`${a}/`) || a.startsWith(`${b}/`);
}

const WRITE_TOOL_NAMES = new Set([
  // Antigravity (agy) file mutation tools
  "write_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "delete_file",
  "notebook_edit",
  // OpenCode file mutation tools
  "write",
  "edit",
  "multiedit",
  "patch",
  "apply_patch",
  "file_write",
  "file_edit",
]);

function extractPathsFromPatchText(patchText: string): string[] {
  const found = new Set<string>();
  for (const line of patchText.split(/\r?\n/)) {
    const applyPatchMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/.exec(line);
    if (applyPatchMatch?.[1]) {
      found.add(applyPatchMatch[1].trim());
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move to:\s+(.+?)\s*$/.exec(line);
    if (moveMatch?.[1]) {
      found.add(moveMatch[1].trim());
      continue;
    }
    const diffMatch = /^\+\+\+\s+(?:b\/)?(.+?)\s*$/.exec(line);
    if (diffMatch?.[1] && diffMatch[1] !== "/dev/null") {
      found.add(diffMatch[1].trim());
    }
  }
  return [...found];
}

function collectPathFields(value: unknown, out: Set<string>): void {
  if (!value || typeof value !== "object") return;
  const obj = value as Record<string, unknown>;
  for (const key of ["Path", "path", "filePath", "file_path", "TargetFile", "target_file", "notebook_path", "file"]) {
    const candidate = obj[key];
    if (typeof candidate === "string" && candidate.trim()) {
      out.add(candidate.trim());
    }
  }
  for (const patchKey of ["patchText", "patch_text", "patch", "diff"]) {
    const candidate = obj[patchKey];
    if (typeof candidate === "string" && candidate.trim()) {
      for (const p of extractPathsFromPatchText(candidate)) out.add(p);
    }
  }
  if (Array.isArray(obj.edits)) {
    for (const item of obj.edits) collectPathFields(item, out);
  }
  if (Array.isArray(obj.files)) {
    for (const item of obj.files) {
      if (typeof item === "string" && item.trim()) out.add(item.trim());
      else collectPathFields(item, out);
    }
  }
}

/**
 * Extracts target file paths from a tool invocation if the tool mutates workspace files.
 * Returns [] for read-only tools or non-file tools.
 */
export function extractEditedPaths(toolName: string, args: unknown): string[] {
  const normalizedName = toolName.trim().toLowerCase();
  if (!WRITE_TOOL_NAMES.has(normalizedName)) return [];
  const found = new Set<string>();
  collectPathFields(args, found);
  return [...found];
}
