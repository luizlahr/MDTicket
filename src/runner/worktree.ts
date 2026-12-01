import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensureIgnored } from "../core/jobs.ts";
import type { IssuesRoot, TicketId } from "../core/types.ts";

export function worktreePath(root: IssuesRoot, id: TicketId): string {
  return join(root, ".worktrees", id);
}

export function branchName(id: TicketId): string {
  return `mdticket/${id}`;
}

export function git(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd }, (error, stdout, stderr) => {
      if (error === null) return resolve(stdout.trim());
      const reason = stderr.trim().split("\n").at(-1) || error.message;
      reject(new Error(`git ${args[0]} failed: ${reason}`));
    });
  });
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

export async function ensureWorktree(root: IssuesRoot, id: TicketId): Promise<string> {
  const path = worktreePath(root, id);
  await ensureIgnored(root, ".worktrees");
  if (await exists(join(path, ".git"))) return path;
  const repo = dirname(root);
  const branch = branchName(id);
  await git(repo, ["worktree", "prune"]);
  const hasBranch = (await git(repo, ["branch", "--list", branch])) !== "";
  await git(repo, ["worktree", "add", ...(hasBranch ? [path, branch] : ["-b", branch, path])]);
  return path;
}

export async function hasWorktree(root: IssuesRoot, id: TicketId): Promise<boolean> {
  return exists(join(worktreePath(root, id), ".git"));
}

/** True when the ticket's worktree holds changes no commit has, so removing it would lose work. */
export async function worktreeIsDirty(root: IssuesRoot, id: TicketId): Promise<boolean> {
  if (!(await hasWorktree(root, id))) return false;
  return (await git(worktreePath(root, id), ["status", "--porcelain"])) !== "";
}

/** Removes the ticket's worktree if it is there. `force` discards uncommitted changes. */
export async function removeWorktree(root: IssuesRoot, id: TicketId, force = false): Promise<void> {
  if (!(await hasWorktree(root, id))) return;
  const path = worktreePath(root, id);
  await git(dirname(root), ["worktree", "remove", ...(force ? ["--force"] : []), path]);
}

/** Removes the ticket's worktree only while it holds nothing uncommitted. */
export async function removeCleanWorktree(root: IssuesRoot, id: TicketId): Promise<void> {
  if (await worktreeIsDirty(root, id)) return;
  await removeWorktree(root, id);
}
