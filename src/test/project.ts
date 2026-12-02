import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { resolveRoot } from "../core/root.ts";
import type { IssuesRoot } from "../core/types.ts";

export const CONFIG = `prefix: MDT
intake: todo
flow:
  mode: single
  command: /poteto-mode
columns:
  - name: backlog
    description: Not ready
  - name: todo
    description: Ready for an agent
  - name: review
    description: Waiting for review
  - name: done
    description: Shipped
`;

export const TEMPLATE_BODY = "\n## Description\n\n<what is needed>\n\n## Notes\n";

export const TEMPLATE = `---
id:
title:
kind: task # task | bug | spike | sprint
phase:
mode: agent
priority:
labels: []
depends_on: []
created:
updated:
---
${TEMPLATE_BODY}`;

export async function tempProject(config = CONFIG): Promise<{ dir: string; root: IssuesRoot }> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "mdt-")));
  const issues = join(dir, ".issues");
  await mkdir(join(issues, "tickets"), { recursive: true });
  await writeFile(join(issues, "config.yaml"), config);
  await writeFile(join(issues, "TEMPLATE.md"), TEMPLATE);
  return { dir, root: await resolveRoot(dir, { MDTICKET_ROOT: issues }) };
}

const run = promisify(execFile);
const GIT_IDENTITY = ["-c", "user.name=mdticket", "-c", "user.email=mdticket@example.invalid", "-c", "commit.gpgsign=false"];

export async function gitProject(config = CONFIG): Promise<{ dir: string; root: IssuesRoot }> {
  const project = await tempProject(config);
  await writeFile(join(project.dir, "README.md"), "# test project\n");
  await run("git", ["init", "-q", "-b", "main"], { cwd: project.dir });
  await run("git", ["add", "README.md"], { cwd: project.dir });
  await run("git", [...GIT_IDENTITY, "commit", "-q", "--no-verify", "-m", "init"], { cwd: project.dir });
  return project;
}

/**
 * Gives the project an `origin` it can really push to: a bare repository beside it, holding the
 * branch the project is on, so a ticket branch has a base to fetch and merge.
 */
export async function addOrigin(dir: string): Promise<string> {
  const origin = `${dir}-origin.git`;
  await run("git", ["init", "-q", "--bare", origin]);
  await run("git", ["remote", "add", "origin", origin], { cwd: dir });
  const { stdout } = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir });
  await run("git", ["push", "-q", "origin", `${stdout.trim()}:refs/heads/${stdout.trim()}`], { cwd: dir });
  return origin;
}

export async function gitCommit(cwd: string, files: readonly string[], message: string): Promise<void> {
  await run("git", ["add", ...files], { cwd });
  await run("git", [...GIT_IDENTITY, "commit", "-q", "--no-verify", "-m", message], { cwd });
}

export async function gitBranches(repo: string): Promise<string[]> {
  const { stdout } = await run("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads"], { cwd: repo });
  return stdout.split("\n").filter((line) => line !== "");
}
