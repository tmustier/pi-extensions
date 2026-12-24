import { execFile, execSync } from "node:child_process";
import { promisify } from "node:util";

import type { DiffStats } from "./types";
import { findCommand } from "./utils.ts";

const execFileAsync = promisify(execFile);

export function isGitRepo(cwd: string): boolean {
  try {
    execSync("git rev-parse --is-inside-work-tree", { cwd, encoding: "utf-8", timeout: 2000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

// Spawning by absolute path matters: libuv searches PATH while the parent
// waits, and each miss costs several milliseconds on macOS. With a long PATH
// that blocked the event loop for ~50ms per git call.
let gitPath: string | undefined;

/** Run git without blocking the event loop. */
async function git(cwd: string, args: string[], timeout = 5000): Promise<string> {
  gitPath ??= findCommand("git") ?? "git";
  const { stdout } = await execFileAsync(gitPath, args, { cwd, encoding: "utf-8", timeout });
  return stdout;
}

/**
 * Path of `cwd` relative to the repository top-level (e.g. "app/"), or "" when
 * `cwd` is the top-level itself. `git status --porcelain` reports paths relative
 * to the repository root, while `git ls-files` (and this widget's node keys) are
 * relative to `cwd` — this prefix lets us translate between the two.
 */
async function getGitPathPrefix(cwd: string): Promise<string> {
  try {
    return (await git(cwd, ["rev-parse", "--show-prefix"], 2000)).trim();
  } catch {
    return "";
  }
}

/** Convert a repo-root-relative path to a cwd-relative one; null if outside cwd. */
function stripPathPrefix(filePath: string, prefix: string): string | null {
  if (!prefix) return filePath;
  if (filePath.startsWith(prefix)) return filePath.slice(prefix.length);
  return null;
}

export async function getGitStatus(cwd: string): Promise<Map<string, string>> {
  const status = new Map<string, string>();
  try {
    // -z keeps paths unquoted and puts a rename's source in its own field.
    const [prefix, output] = await Promise.all([getGitPathPrefix(cwd), git(cwd, ["status", "--porcelain", "-z"])]);
    const entries = output.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.length < 3) continue;
      const statusCode = entry.slice(0, 2).trim() || "?";
      if (statusCode.startsWith("R") || statusCode.startsWith("C")) i += 1; // Skip the source path.
      const filePath = stripPathPrefix(entry.slice(3), prefix);
      if (filePath) status.set(filePath, statusCode);
    }
  } catch {}
  return status;
}

/** Tracked and untracked (not ignored) files, relative to `cwd`. */
export async function getGitFileList(cwd: string): Promise<string[]> {
  const output = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).catch(() => "");
  return [...new Set(output.split("\0").filter(Boolean))];
}

export async function getGitBranch(cwd: string): Promise<string> {
  try {
    return (await git(cwd, ["branch", "--show-current"], 2000)).trim();
  } catch {
    return "";
  }
}

export async function getGitDiffStats(cwd: string): Promise<Map<string, DiffStats>> {
  const stats = new Map<string, DiffStats>();
  try {
    // `diff HEAD` covers staged and unstaged changes together. --relative keeps
    // paths relative to cwd (and scoped to it) so they match the widget's
    // cwd-relative node keys even when cwd is a subdirectory of the repository.
    // -z keeps paths unquoted and puts a rename's two paths in their own fields.
    const output = await git(cwd, ["diff", "--relative", "--numstat", "-z", "HEAD"]);
    const fields = output.split("\0");
    for (let i = 0; i < fields.length; i++) {
      const [added, deleted, ...rest] = fields[i].split("\t");
      if (deleted === undefined) continue;
      let filePath = rest.join("\t"); // A path may itself contain tabs.
      if (!filePath) filePath = fields[(i += 2)]; // Rename: source, then destination.
      stats.set(filePath, { additions: parseInt(added, 10) || 0, deletions: parseInt(deleted, 10) || 0 });
    }
  } catch {}
  return stats;
}
