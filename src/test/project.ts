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
