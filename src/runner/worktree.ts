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

function git(cwd: string, args: readonly string[]): Promise<string> {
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
