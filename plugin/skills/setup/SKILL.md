---
name: setup
description: Install MDTicket in this project. Proposes kanban columns and an agent flow from the project's skills, writes .issues/config.yaml and initializes the tickets folder. Use to set up, install or reconfigure MDTicket.
---

# Set up MDTicket

MDTicket keeps tickets as markdown files in `.issues/` at the project root. While its board runs, it starts headless Claude Code sessions on tickets that enter agent columns. Your job: draft a config that fits this project, settle it with the user in one round of questions, write it, and initialize.

## 1. Locate the CLI

Run `mdticket help`. If the command is not found, use `sh "${CLAUDE_PLUGIN_ROOT}/bin/mdticket"` wherever this skill says `mdticket`. Run every command from the project root of the main checkout, not from a worktree.

If it exits with "mdticket needs Node.js", stop. Show the user that message: MDTicket needs Node.js 24 or newer, and the user must install it and restart Claude Code before the board, the runner or the mdticket MCP tools work.

## 2. Check for an existing install

If `.issues/config.yaml` exists, the project is already set up. Tell the user, run `mdticket validate`, summarize the columns and flow, and ask whether to review and edit the config or keep it. Edit `config.yaml` in place and go to step 6; `.issues/` holds the tickets and their run history, so it stays. A renamed or removed column strands the tickets in it: `mdticket validate` lists them and `mdticket move <id> <column>` rehomes each one.

## 3. Gather evidence

- Skills and slash commands: this session's skill list, `.claude/skills/*/SKILL.md`, `.claude/commands/*.md` and `~/.claude/skills/*/SKILL.md`. Sort them into **flow** skills, which take a task from plan to finished change (for example `/poteto-mode` or `/factory`), and **phase** skills, which do one step (plan, implement, review, QA, docs, release).
- `CLAUDE.md` or `AGENTS.md`, and the project's scripts (`package.json`, `Makefile`, `justfile`, `pyproject.toml`): how it tests, lints and builds. These commands become `allowed_tools` and the checks script in step 7.

## 4. Draft

Draft every field of the schema in step 6, then show the draft to the user as YAML.

- `prefix`: 2 to 5 uppercase letters from the repo name, like `MDT`.
- Flow mode: `single` when a flow skill fits, so `flow.command` runs once when a ticket enters the intake column. `per_phase` when only phase skills fit, so each column with a `skill` starts it when a ticket enters, and columns without one belong to humans.
- `columns`: 3 to 6 of the user's own columns in board order, each with a one-line `description` of what a ticket sitting there means. Every board then ends with two locked columns you show in the draft but never reorder, rename or drop: `need-human` (a delivery that needs a human decision; its pull request stays open) and `done`. New tickets land in the first column. A run that finishes with success moves its ticket to the next column, except in the last agent column, where the runner opens a pull request instead. Tickets in `done` count as finished and unblock their dependents. In `single` mode the intake column is the last column of your own: delivery moves tickets straight from it to `need-human` or `done`, so a column after it would never receive one.
- `intake`: in `single` mode, the column that starts the flow, usually the second (`todo`). `per_phase` still requires it: name the first column with a skill.
- `context` (optional, per column): instructions appended to the run prompt for that column, like which tests must pass.
- `reviews` and `max_rounds` (optional): the reviews every run must pass before it finishes, each an independent subagent with fresh context, and how many rounds of fixing may follow failed reviews. The default is one `code` review over 3 rounds. Add `security`, `api` or a project-specific review with `instructions` when the project warrants it.
- Models (optional): a top-level `model` and `effort` as the default for every run, and per-column `model`, `effort` or `max_budget_usd` where a phase warrants it. Leave them out to use the user's Claude Code defaults.
- `allowed_tools`: the test, lint and build commands from step 3, as rules like `Bash(npm test:*)`.

## 5. Ask once

Call AskUserQuestion once with four questions: prefix, flow mode (with its command or per-column skills), columns, and intake. Put your draft first in each, marked recommended, plus one or two real alternatives. Say that `need-human` and `done` are locked, so the column question is about the columns before them. Free-text answers override the draft. Change reviews, models, context or allowed tools only when the user asks.

## 6. Write, initialize, validate

Write `.issues/config.yaml`. Comments are allowed and survive init.

```yaml
prefix: MDT                     # ticket ids become MDT-1, MDT-2, ...
intake: todo                    # one of the column names
flow:
  mode: single                  # single | per_phase
  command: /poteto-mode         # single only: the flow to run
columns:                        # board order; new tickets land in the first
  - name: backlog               # no commas or surrounding spaces
    description: Captured, not ready to work on
  - name: todo
    description: Ready; entering it starts the agent flow
    # skill: /plan              # per_phase only: runs when a ticket enters
    context: Run npm test before finishing.   # optional, added to the prompt
    model: opus                 # optional overrides for runs started here
    effort: high                # low | medium | high | xhigh | max
    max_budget_usd: 5
  - name: need-human            # locked: always second to last, listed only to reword it
    description: Waiting for a human decision; its pull request stays open
  - name: done                  # locked: always last
    description: Accepted
reviews:                        # every run passes these before it finishes; default [{name: code}]
  - name: code
  - name: security
    instructions: Look for auth, data and injection holes
max_rounds: 3                   # rounds of fixing after failed reviews or checks; default 3
checks_timeout_minutes: 15      # how long .issues/checks.sh may run; default 15
model: sonnet                   # optional default for every run
effort: medium                  # optional default
max_budget_usd: 10              # optional default cap per run, in USD
max_parallel: 2                 # concurrent runs; default 2
permission_mode: acceptEdits    # manual | acceptEdits | plan | bypassPermissions | dontAsk | auto
allowed_tools:                  # extra tool rules for headless runs
  - Bash(npm test:*)
```

Run `mdticket init` with no flags. It validates the config and creates `tickets/`, `TEMPLATE.md`, a starter `checks.sh` and the `.gitignore` entries, keeping any file that exists. Then run `mdticket validate`. This step is done when it prints `<path> is valid`; until then, fix `config.yaml` and rerun both.

## 7. Fill in the checks script

`.issues/checks.sh` is the gate: nothing merges and no pull request opens until it exits 0. The runner runs it with `sh .issues/checks.sh` from the root of the ticket's worktree, after merging the base branch in, with `MDTICKET_TICKET` and `MDTICKET_BASE` in the environment. A failure sends the ticket back to its agent with the output and spends one of its `max_rounds`.

`mdticket init` writes a commented starter that passes. Replace its body with this project's real commands, from the evidence in step 3, newest first in the order a human would run them: install, lint, typecheck, test, build. Start the body with `set -e` so the first failure stops it. Keep it quick enough to finish inside `checks_timeout_minutes`, and leave out anything that needs a secret, a network service or a human.

```sh
#!/bin/sh
set -e
npm run lint
npm run typecheck
npm test
```

Then show the user the file you wrote and say three things: it is the gate for every ticket, it is theirs to edit at any time, and nothing merges while it fails. If the project has no checks worth running, say so and leave the starter as it is: tickets then deliver with a note that nothing gated them.

## 8. Offer to tune the template

`.issues/TEMPLATE.md` shapes every new ticket: YAML frontmatter, then `##` sections that agents fill one at a time. Offer to adapt the sections to this project, for example acceptance criteria that name its test commands. Keep the frontmatter keys. Run `mdticket validate` after any edit.

## 9. Check delivery

A finished run becomes a pull request once the checks pass: the runner pushes `mdticket/<ID>`, opens the pull request with `gh`, and squash-merges it into `done` when the agent rated the ticket `low` or `medium` risk. `high`, `extreme` and unrated tickets go to `need-human` with the pull request left open.

So delivery needs a GitHub remote and a signed-in `gh`. Check both: `git remote -v` should show a GitHub `origin`, and `gh auth status` should report a logged-in account. If either is missing, say so now and tell the user to add the remote or run `gh auth login`; without them every finished ticket lands in `need-human` with a note saying why, and no work is lost.

## 10. Hand off

Explain permissions in one short paragraph: headless runs cannot ask for approval. `permission_mode: acceptEdits` lets agents edit files, and every other tool they need goes in `allowed_tools` as a rule like `Bash(npm test:*)`. The runner already allows the `mdticket` CLI and its MCP tools, and `git add` and `git commit` inside the ticket's worktree. Agents never push. Keep `acceptEdits` unless the user names another mode.

Then suggest committing `.issues/` (run state in `.issues/.jobs/` and the worktrees stay out of git) and starting the board with `/mdticket:board`. Say that `checks.sh` has to be committed: the gate runs the copy in the ticket's own worktree, so an uncommitted script never runs.
