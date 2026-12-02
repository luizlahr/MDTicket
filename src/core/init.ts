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

/** The project's own checks script, beside config.yaml. */
export const CHECKS = "checks.sh";

export function checksPath(root: IssuesRoot): string {
  return join(root, CHECKS);
}

/** What `mdticket init` leaves for the user to fill in. It must pass, so a fresh project delivers. */
export const CHECKS_SCRIPT = `#!/bin/sh
# The MDTicket runner runs this script before it opens a pull request for a
# finished ticket, with \`sh .issues/${CHECKS}\` from the root of the ticket's
# worktree, after merging in the branch the pull request targets.
#
# Exit 0 and the ticket is delivered. Any other exit, or no exit within
# checks_timeout_minutes, sends the ticket back to its agent with the output and
# costs it a round; nothing is pushed until this passes.
#
# This file is yours to edit: put in the commands you would want run before a
# change of yours merges, such as lint, typecheck, tests and build. Two
# variables are set: MDTICKET_TICKET (the ticket id) and MDTICKET_BASE (the base
# branch). The full output is kept in .issues/.jobs/\$MDTICKET_TICKET.checks.log.
#
# Uncomment and adapt, or write your own:
#
# set -e
# npm ci
# npm run lint
# npm run typecheck
# npm test
# npm run build

echo "No checks yet: edit .issues/${CHECKS} to add this project's own."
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
  const checks = checksPath(root);
  if (await writeNew(checks, CHECKS_SCRIPT)) created.push(checks);
  await ensureIgnored(root, ".jobs");
  await ensureIgnored(root, ".worktrees");
  return { root, created };
}
