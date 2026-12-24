import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { getGitDiffStats, getGitStatus } from "../files-widget/git.ts";

test("git status keeps unusual paths and renames intact", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "files-widget-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });
  git("init", "-q");
  for (const name of ["a b.txt", "café.txt", "plain.txt"]) writeFileSync(join(root, name), `${name}\n`.repeat(20));
  git("add", ".");
  git("commit", "-qm", "init");
  git("rm", "-q", "a b.txt");
  writeFileSync(join(root, "café.txt"), "y\n");
  git("mv", "plain.txt", "new name.txt");

  assert.deepEqual(
    Object.fromEntries(await getGitStatus(root)),
    { "a b.txt": "D", "café.txt": "M", "new name.txt": "R" },
  );
});

test("git diff stats count staged changes once", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "files-widget-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });
  const write = (name, text) => writeFileSync(join(root, name), text);
  git("init", "-q");

  // Without a commit there is no HEAD to compare with, so there are no counts.
  write("staged.txt", "1\n");
  git("add", ".");
  assert.deepEqual(Object.fromEntries(await getGitDiffStats(root)), {});

  write("both.txt", "1\n");
  git("add", ".");
  git("commit", "-qm", "init");
  write("staged.txt", "1\n2\n");
  write("both.txt", "1\n2\n");
  git("add", ".");
  write("both.txt", "1\n2\n3\n");

  assert.deepEqual(Object.fromEntries(await getGitDiffStats(root)), {
    "both.txt": { additions: 2, deletions: 0 },
    "staged.txt": { additions: 1, deletions: 0 },
  });
});

test("git diff stats key unusual paths and renames like git status does", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "files-widget-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });
  const names = ["a b.txt", "café.txt", "plain.txt"];
  git("init", "-q");
  for (const name of names) writeFileSync(join(root, name), `${name}\n`.repeat(20));
  git("add", ".");
  git("commit", "-qm", "init");
  git("mv", "plain.txt", "নতুন name.txt");
  for (const name of ["a b.txt", "café.txt", "নতুন name.txt"]) writeFileSync(join(root, name), "y\n", { flag: "a" });

  const stats = await getGitDiffStats(root);
  assert.deepEqual(Object.fromEntries(stats), {
    "a b.txt": { additions: 1, deletions: 0 },
    "café.txt": { additions: 1, deletions: 0 },
    "নতুন name.txt": { additions: 1, deletions: 0 },
  });
  assert.deepEqual([...stats.keys()].sort(), [...(await getGitStatus(root)).keys()].sort());
});
