# MDTicket

Markdown tickets and a local kanban board that put Claude Code to work. Move a ticket into your intake column and an agent rates its risk, does the work in its own git worktree, runs your reviews, and opens a pull request. Low-risk changes merge themselves. Risky ones wait for you.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/board-dark.png">
  <img alt="The MDTicket board: tickets with risk badges, review rounds, costs and pull requests across Backlog, Todo, Need human and Done" src="docs/screenshots/board-light.png">
</picture>

Tickets are plain markdown files in your repo, so they diff, review and merge like code. There is no server to host and no account to create: the board runs on your machine, next to your code.

## What it does

- **Tickets as files.** Each ticket is `.issues/tickets/<ID>.md`: YAML frontmatter for the fields, markdown sections for the content. Edit them on the board or in your editor.
- **Agents start themselves.** Moving a ticket into the intake column starts a headless Claude Code session on it. Run one flow command for the whole job (`/poteto-mode`, `/factory`, any skill), or one skill per column.
- **Risk decides who merges.** The agent rates every ticket `low`, `medium`, `high` or `extreme` before it touches anything. After the work passes review, MDTicket opens a pull request. Low and medium risk squash-merge and land in **Done**. High and extreme go to **Need human** with the pull request open.
- **Your checks guard every merge.** Before any pull request opens, MDTicket brings the branch up to date with your base branch and runs `.issues/checks.sh`, a script you own: lint, typecheck, tests, build. If it fails, the agent gets the error output and goes back to fix it.
- **Reviews in rounds.** Configure the reviews every change must pass (code, security, API, your own). Each runs as an independent subagent. A failed review starts a new round: the agent fixes the finding and reviews again. The card shows each round's results as badges.
- **Live status at a glance.** One dot per card: gray idle, blue ring queued, blinking blue working, purple waiting on you, red failed, green succeeded.
- **Parallel, isolated runs.** Every run gets its own git worktree and branch (`mdticket/<ID>`). Unblocked tickets run side by side up to `max_parallel`. The rest queue in order.
- **Model and cost per ticket.** Pick a model, effort and budget per column. Each card shows the model and what the ticket cost, broken down by round and model in the side panel.
- **Questions instead of guesses.** An agent that needs a decision flags the ticket and stops. Answer in a note, unflag, and it resumes the same session.
- **Your tickets too.** Mark a ticket `manual` and agents leave it alone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/panel-dark.png">
  <img alt="A ticket's side panel: risk and cost summary, editable sections, and the review history by round" src="docs/screenshots/panel-light.png">
</picture>

## Requirements

- [Claude Code](https://claude.com/claude-code), signed in (`claude auth login`)
- Node.js 24 or later. MDTicket finds it on your PATH or in nvm, volta, fnm, mise, asdf or Homebrew.
- A git repository with a commit identity (`git config user.name` and `user.email`), since syncing a ticket's branch with the base branch makes a merge commit. To deliver pull requests: a GitHub remote named `origin` and the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`).

## Install

```sh
claude plugin marketplace add luizlahr/MDTicket
claude plugin install mdticket@mdticket
```

Restart Claude Code so it loads the plugin's MCP server.

## Quick start

In your project, run:

```
/mdticket:setup
```

Setup reads your skills, slash commands and scripts, then drafts a board: a ticket prefix, your columns, the intake column and the agent flow. You confirm or change it in one round of questions. It writes `.issues/config.yaml`, creates the ticket template, writes `.issues/checks.sh` from your project's lint and test commands, and checks that delivery will work. Open `checks.sh` afterwards and make it yours: see [Checks before merge](#checks-before-merge).

Then start the board:

```
/mdticket:board
```

It prints a URL such as `http://127.0.0.1:4317`. Create a ticket, fill in its sections, and drag it into the intake column. The board must be running for agents to start. Each project has one board: starting it again prints the running board's URL.

## How a ticket flows

```
Backlog ──▶ Todo (intake) ──▶ agent: rate risk → work → commit → reviews ⟲ rounds
                                   │
                                   ▼
                     sync with base, run .issues/checks.sh
                          │ fail                 │ pass
                          ▼                      ▼  pull request opened
              back to the agent with    low / medium ─┴─ high / extreme
              the error output (new           │                │
              round, same session)      squash-merge      Need human  (PR stays open)
                                              │                │  you merge or close it
                                              ▼                ▼
                                             Done ◀────────────┘
```

`Need human` and `Done` are always the last two columns. If anything in delivery fails, for example no GitHub remote, a rejected push or a merge conflict, the ticket goes to **Need human** with a note saying why. Nothing merges unless every step succeeded.

## Checks before merge

`.issues/checks.sh` is your merge gate. It is a plain shell script, and it belongs to you: put in it whatever must pass before code lands in your base branch.

```sh
#!/bin/sh
# MDTicket runs this before opening a pull request for a ticket.
# Exit 0 to pass. Any other exit sends the ticket back to its agent
# with this script's output.
set -e

npm run lint
npm run typecheck
npm test
npm run build
```

- **Setup writes the first version** from your project's own lint, typecheck, test and build commands, and shows it to you. Edit it any time: add a linter, drop a slow suite, call `make ci`. (`mdticket init` on its own writes a starter that only prints a reminder and passes, with commented examples to uncomment.)
- **Commit it.** The gate runs the copy in the ticket's worktree, which comes from your committed history. An edit you haven't committed doesn't run.
- **It runs from the ticket's worktree root** with `sh .issues/checks.sh`, after the branch is merged with the latest base branch, so it tests what will actually merge. `MDTICKET_TICKET` holds the ticket id and `MDTICKET_BASE` the base branch, if your checks need them.
- **A failure goes back to the agent.** MDTicket records a failed `checks` badge on the round, resumes the same agent session with the last 80 lines of output and the path to the full log (`.issues/.jobs/<ID>.checks.log`), and starts a new round. A merge conflict with the base branch goes back the same way, with the conflicting files listed. Nothing is pushed until the checks pass.
- **Rounds are limited.** Check failures count toward `max_rounds`. When they run out, the ticket turns red with the last failure as its note and stays in its column for you.
- **It times out** after `checks_timeout_minutes` (15 by default), which counts as a failure.
- **No script, no gate.** Delete `.issues/checks.sh` and delivery skips the step, with a note on the ticket saying so. `mdticket validate` reminds you when it is missing.

Agents also run the script themselves before they finish, so most failures are fixed inside the session. The runner's run is the one that decides.

### Risk levels

| Risk | Meaning | After review |
| --- | --- | --- |
| low | Contained change, easy to verify, nothing sensitive | Merged |
| medium | Several files or behaviours, or shared code | Merged |
| high | Data, money, auth, permissions, migrations, concurrency, CI or deploy config, new dependencies, on-disk formats, or anything hard to undo | Need human |
| extreme | Production data or infrastructure, security boundaries, irreversible or bulk destructive changes | Need human |

A ticket that finishes without a rating counts as high.

## Configuration

`.issues/config.yaml`, written by setup and safe to edit by hand:

```yaml
prefix: MDT                     # ticket ids become MDT-1, MDT-2, ...
intake: todo                    # the column that starts the agent flow
flow:
  mode: single                  # single: one command runs the whole job
  command: /poteto-mode         # per_phase: each column's `skill` runs instead
columns:                        # your columns; need-human and done are appended
  - name: backlog
    description: Captured, not ready to work on
  - name: todo
    description: Ready; entering it starts the agent flow
    context: Run npm test before finishing.   # added to the agent's prompt
    model: opus                 # per-column overrides
    effort: high
    max_budget_usd: 5
reviews:                        # every run passes these before it finishes
  - name: code
  - name: security
    instructions: Look for auth, data and injection holes
max_rounds: 3                   # fixing rounds after failed reviews or checks
checks_timeout_minutes: 15      # time limit for .issues/checks.sh
model: sonnet                   # default model for every run
max_parallel: 2                 # concurrent runs
permission_mode: acceptEdits    # how headless runs handle permissions
allowed_tools:                  # extra pre-approved tools for runs
  - Bash(npm test:*)
```

Run `mdticket validate` after editing. It lists every problem at once, including tickets stranded in a renamed column.

## Files in your project

```
.issues/
  config.yaml        columns, flow, reviews, models
  TEMPLATE.md        the template for new tickets; editing it never changes existing ones
  checks.sh          your merge gate: lint, tests, build; edit it freely
  tickets/
    MDT-11.md        one ticket: frontmatter fields and markdown sections
  .jobs/             gitignored: agent run state
    MDT-11.jsonl     the ticket's append-only event log
  .worktrees/        gitignored: one git worktree per running ticket
```

The board and humans own the ticket files. Agents and the runner own `.jobs/`, and change tickets only through the `mdticket` CLI or MCP tools. Each field has a single writer, so the board and parallel agents never overwrite each other.

## For agents

Agents report through the `mdticket` MCP tools, which the runner pre-approves, or through the `mdticket` CLI the plugin puts on their PATH:

| Command | Use |
| --- | --- |
| `mdticket rate <id> <level> --note why` | Rate the risk before starting |
| `mdticket note <id> <text>` | Record progress |
| `mdticket flag <id> <question>` | Ask a human and stop |
| `mdticket event <id> review_set '{"reviews":["code"]}'` | Start a review round |
| `mdticket event <id> review_result '{"review":"code","status":"failed","note":"why"}'` | Record a review result |
| `mdticket event <id> round_started` | Start a new round after failed reviews |
| `sh .issues/checks.sh` | Run the project's checks before finishing |
| `mdticket finish <id> success\|failed --note text` | End the run |

`mdticket help` lists every command, including `new`, `list`, `show`, `move` and `serve`.

## Costs

Costs are Claude Code's own estimate at API prices, from each run's result. On a subscription plan they are not what you are billed. Sessions you run by hand outside the board record no cost.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, conventions and how to send a pull request. Design decisions live in [.docs/v1-decisions.md](.docs/v1-decisions.md).

## Roadmap

- Agents beyond Claude Code, such as Codex and Cursor

## License

[MIT](LICENSE) © Luiz Lahr
