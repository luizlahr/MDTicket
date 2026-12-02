# Contributing to MDTicket

Thanks for helping. This guide covers setting up the repo, the commands you will use, and what a pull request needs.

## Set up

You need Node.js 24 or later, pnpm, and git. The source is TypeScript that Node runs directly, with no compile step in development.

```sh
git clone https://github.com/luizlahr/MDTicket.git
cd MDTicket
pnpm install
npm run check
```

`npm run check` typechecks, runs every test, and confirms that `plugin/dist` matches a fresh build. It must pass before you open a pull request.

To try changes against a real Claude Code session, you also need the `claude` CLI, signed in (`claude auth login`).

## Repository layout

| Path | What lives there |
| --- | --- |
| `src/core/` | The domain: config parsing, ticket files, the job event log and its fold, the board model. Pure functions where possible. |
| `src/runner/` | Starts headless `claude -p` sessions in git worktrees, records usage, and delivers finished tickets: syncs with the base branch, runs the project's `.issues/checks.sh`, sends failures back for rework, opens and merges pull requests (`deliver.ts`). |
| `src/server/` | The board's HTTP server: JSON API and server-sent events. |
| `src/mcp/` | The MCP server agents use to report progress. |
| `src/cli/` | The `mdticket` command. |
| `web/` | The board UI: React and Vite. |
| `plugin/` | The Claude Code plugin as it ships: manifest, skills, MCP config, `bin/` shim and the prebuilt `dist/`. |
| `scripts/` | `release` (builds `plugin/dist`), `demo` (seeds a sample board), `dev` (board with hot reload). |
| `.docs/` | Design decisions. Read `v1-decisions.md` before changing behaviour. |

## Commands

| Command | Does |
| --- | --- |
| `npm test` | Runs all tests with `node:test`. |
| `npm run typecheck` | Typechecks the server and the web app. |
| `npm run dev` | Seeds a demo project and serves the board with hot reload. |
| `npm run demo` | Builds the web app and serves the demo board. |
| `npm run release` | Rebuilds `plugin/dist` and the plugin manifest. |
| `npm run check` | All of the above checks, as CI would run them. |

## Conventions

- **Data first.** Name the data shape before writing logic. Job state is a fold over an append-only event log (`.issues/.jobs/<ID>.jsonl`); add an event type rather than mutable state.
- **Types carry the rules.** Ids, phases and roots are branded types. Parse external input (YAML, JSON, CLI arguments) at the boundary, then trust the types inside.
- **Erasable TypeScript only.** Node strips types without transforming code, so no enums, namespaces or parameter properties. Imports use `.ts` extensions.
- **Test behaviour.** Tests assert what a user or agent can observe: files on disk, CLI output, API responses. Runner tests use a fake `claude` (`src/test/fake-claude.ts`) and never call the real one.
- **Commit the build.** Claude Code installs plugins by copying the git repo, so `plugin/dist` is committed. Run `npm run release` and commit `plugin/` with any change to `src/` or `web/`. `npm run check` fails when you forget.
- **Keep the user contract documented.** Config keys, the `checks.sh` contract (how it runs, its environment, what a failure does), CLI commands and job events are things users and their agents rely on. A change to any of them updates `README.md` and `.docs/v1-decisions.md` in the same pull request.
- **Small comments.** Code explains itself where it can. A comment says why, never what.

## Pull requests

1. Open an issue first for anything bigger than a bug fix, so we can agree on the design.
2. Keep each pull request to one change, with tests for new behaviour.
3. Run `npm run check`.
4. Describe what changed for the user and how you verified it. Screenshots help for UI changes.

## Reporting bugs

Open an issue with your Node.js and Claude Code versions (`node -v`, `claude -v`), what you did, what you expected, and what happened. For a failed agent run, attach the ticket's job log from `.issues/.jobs/<ID>.jsonl` after removing anything private.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
