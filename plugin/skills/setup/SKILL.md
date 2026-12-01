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
- `CLAUDE.md` or `AGENTS.md`, and the project's scripts (`package.json`, `Makefile`, `justfile`, `pyproject.toml`): how it tests, lints and builds. These commands become `allowed_tools`.

## 4. Draft

Draft every field of the schema in step 6, then show the draft to the user as YAML.

- `prefix`: 2 to 5 uppercase letters from the repo name, like `MDT`.
- Flow mode: `single` when a flow skill fits, so `flow.command` runs once when a ticket enters the intake column. `per_phase` when only phase skills fit, so each column with a `skill` starts it when a ticket enters, and columns without one belong to humans.
- `columns`: 3 to 6 in board order, each with a one-line `description` of what a ticket sitting there means. New tickets land in the first column. A run that finishes with success moves its ticket to the next column, so follow each agent column with the column the work should land in, usually a human review. Tickets in the last column count as done and unblock their dependents.
- `intake`: in `single` mode, the column that starts the flow, usually the second (`todo`). `per_phase` still requires it: name the first column with a skill.
- `context` (optional, per column): instructions appended to the run prompt for that column, like which tests must pass.
- Models (optional): a top-level `model` and `effort` as the default for every run, and per-column `model`, `effort` or `max_budget_usd` where a phase warrants it. Leave them out to use the user's Claude Code defaults.
- `allowed_tools`: the test, lint and build commands from step 3, as rules like `Bash(npm test:*)`.

## 5. Ask once

Call AskUserQuestion once with four questions: prefix, flow mode (with its command or per-column skills), columns, and intake. Put your draft first in each, marked recommended, plus one or two real alternatives. Free-text answers override the draft. Change models, context or allowed tools only when the user asks.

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
  - name: review
    description: Agent finished; a human reviews the change
  - name: done
    description: Accepted
model: sonnet                   # optional default for every run
effort: medium                  # optional default
max_budget_usd: 10              # optional default cap per run, in USD
max_parallel: 2                 # concurrent runs; default 2
permission_mode: acceptEdits    # manual | acceptEdits | plan | bypassPermissions | dontAsk | auto
allowed_tools:                  # extra tool rules for headless runs
  - Bash(npm test:*)
```

Run `mdticket init` with no flags. It validates the config and creates `tickets/`, `TEMPLATE.md` and the `.gitignore` entries, keeping any file that exists. Then run `mdticket validate`. This step is done when it prints `<path> is valid`; until then, fix `config.yaml` and rerun both.

## 7. Offer to tune the template

`.issues/TEMPLATE.md` shapes every new ticket: YAML frontmatter, then `##` sections that agents fill one at a time. Offer to adapt the sections to this project, for example acceptance criteria that name its test commands. Keep the frontmatter keys. Run `mdticket validate` after any edit.

## 8. Hand off

Explain permissions in one short paragraph: headless runs cannot ask for approval. `permission_mode: acceptEdits` lets agents edit files, and every other tool they need goes in `allowed_tools` as a rule like `Bash(npm test:*)`. The runner already allows the `mdticket` CLI and its MCP tools. Keep `acceptEdits` unless the user names another mode.

Then suggest committing `.issues/` (run state in `.issues/.jobs/` and the worktrees stay out of git) and starting the board with `/mdticket:board`.
