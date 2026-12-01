import { access, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadConfig, stringifyConfig } from "./config.ts";
import { ensureIgnored } from "./jobs.ts";
import { MdtError, isErrnoCode } from "./parse.ts";
import { resolveRoot } from "./root.ts";
import type { Config, IssuesRoot } from "./types.ts";

export const TEMPLATE = `---
id:
title:
kind: task # task | bug | spike | sprint
phase:
mode: agent # agent | manual
priority:
assignee:
reporter:
labels: []
parent:
depends_on: []
rank:
created:
updated:
closed:
---

## Description

<description of the current need>

### Goal

<goal in one or two sentences>

### Scope

-

### Out of scope

-

## Technical considerations

<related files, blockers, and anything to keep in mind while working on it>

## Acceptance criteria

- [ ]

## Tests

<tests needed, by type or tool, or manual steps>

## Notes

<anything worth keeping for history or the next phase>
`;

async function writeNew(path: string, text: string): Promise<boolean> {
  try {
    await writeFile(path, text, { flag: "wx" });
    return true;
  } catch (error) {
    if (isErrnoCode(error, "EEXIST")) return false;
    throw error;
  }
}

export async function initProject(dir: string, config?: Config): Promise<{ root: IssuesRoot; created: string[] }> {
  const issues = resolve(dir, ".issues");
  const configPath = join(issues, "config.yaml");
  let wroteConfig = false;
  if (config !== undefined) {
    await mkdir(issues, { recursive: true });
    wroteConfig = await writeNew(configPath, stringifyConfig(config));
  } else if (!(await access(configPath).then(() => true, () => false))) {
    throw new MdtError("root_not_found", `${configPath} does not exist; run mdticket init --prefix P to create it`);
  }
  const root = await resolveRoot(dir, { MDTICKET_ROOT: issues });
  await loadConfig(root);
  const created = wroteConfig ? [join(root, "config.yaml")] : [];
  const tickets = join(root, "tickets");
  if ((await mkdir(tickets, { recursive: true })) !== undefined) created.push(tickets);
  const template = join(root, "TEMPLATE.md");
  if (await writeNew(template, TEMPLATE)) created.push(template);
  await ensureIgnored(root, ".jobs");
  await ensureIgnored(root, ".worktrees");
  return { root, created };
}
