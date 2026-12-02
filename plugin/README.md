# MDTicket

Markdown tickets in `.issues/` and a local kanban board that starts Claude Code on tickets as they move between columns.

## Install

Requires Node.js 24 or later. The plugin finds it on your PATH or in nvm, volta, fnm, mise, asdf or Homebrew.

```sh
claude plugin marketplace add luizlahr/MDTicket
claude plugin install mdticket@mdticket
```

## Set up a project

Run `/mdticket:setup` in the project. It reads your skills and scripts, proposes columns and an agent flow, asks you to confirm them, then writes `.issues/config.yaml`, creates the ticket folder and template, and writes `.issues/checks.sh` from your lint, test and build commands.

## Checks before merge

`.issues/checks.sh` must pass before any ticket's pull request opens. It runs from the ticket's worktree after syncing with the base branch; exit 0 passes, and a failure sends the output back to the agent for another round. The script is yours: edit it to add or remove checks. See the [main README](https://github.com/luizlahr/MDTicket#checks-before-merge) for the full contract.

## Run the board

Run `/mdticket:board` to start the board and get its URL. Moving a ticket into an agent column starts a headless Claude Code session in its own git worktree. The board starts agents only while it is running.

Agents report progress through the `mdticket` MCP tools, or through the `mdticket` CLI that this plugin puts on the Bash PATH. `mdticket help` lists the commands.

## Update the build

The plugin ships prebuilt in `dist/`. After changing the source, run `npm run release` at the repo root and commit `plugin/`.
