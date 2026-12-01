# V1 decisions

Scope source: [initial-idea.md](initial-idea.md). This file records what was settled before development.

## Release plan

- **V1**: Claude Code only. Local board per project. Both trigger modes (single flow, skill per phase). Manual tickets. Parallel runs in git worktrees.
- **V2**: review badges per round (the data model ships in V1, only UI and flow work remain).
- **V3**: other harnesses (Cursor, Codex).

## Layout in the host project

```
.issues/
  config.yaml        prefix, columns (name, description, skill, context), intake column, flow mode
  TEMPLATE.md        used for new tickets only; editing it never touches existing tickets
  tickets/
    MDT-11.md        human-owned content and phase
  .jobs/             gitignored
    MDT-11.jsonl     agent-owned run state, append-only event log
```

## Ownership split

One writer per field removes the board/agent write conflict.

| Data | Lives in | Written by |
| --- | --- | --- |
| title, kind, priority, labels, depends_on, rank, mode, phase, body | `tickets/<id>.md` frontmatter and body | Human via board; agents only change `phase`, through the CLI/MCP |
| status, round, session id, worktree, reviews, agent notes, activity | `.jobs/<id>.jsonl` | Agents and runner, only through the CLI/MCP |

## Job file format

JSON Lines, one event per line, appended with `O_APPEND`. Current state is a fold over the events. The fold counts rounds itself (`run_started` opens round 1, each `round_started` adds one), so events never carry a round number.

Why this format:
- Agents write one small JSON object per call. No read-modify-write, so parallel agents and the runner never clobber each other.
- History comes free: rounds, review badges per round, and the activity feed are all replays of the log.
- Every line parses on its own, so a crash mid-write loses at most one line.

```jsonl
{"t":"2026-12-01T10:02:11Z","type":"run_started","session":"a1b2…","worktree":"../wt/MDT-11","flow":"/poteto-mode"}
{"t":"2026-12-01T10:09:40Z","type":"review_set","reviews":["security","api","quality"]}
{"t":"2026-12-01T10:15:02Z","type":"review_result","review":"api","status":"failed","note":"missing 401 test"}
{"t":"2026-12-01T10:15:30Z","type":"round_started"}
{"t":"2026-12-01T10:20:00Z","type":"flagged","note":"Two queue libs fit; see options"}
{"t":"2026-12-01T10:41:00Z","type":"unflagged","by":"human"}
{"t":"2026-12-01T10:55:00Z","type":"run_finished","status":"success"}
```

## Status dot

| State | Color |
| --- | --- |
| idle | static gray |
| working | blinking blue |
| failed | static red |
| success | static green, then the ticket auto-advances to the next column |
| waiting on human (flagged) | static purple |

Blocked by `depends_on` is not a dot color. The card renders dashed with a lock and the blocking ids.

## Behavior

- **Trigger**: the board server spawns `claude -p` headless when a ticket enters the intake column (single flow) or any column with a skill (per-phase mode). It records the session id in the job log.
- **Unflag**: resumes with `claude --resume <session>` if the run had not finished.
- **Manual tickets**: `mode: manual` in frontmatter. The runner never starts an agent for them.
- **Parallelism**: each run gets its own git worktree. Unblocked tickets may run concurrently.
- **Drag and drop**: allowed only while the ticket is not `working`.
- **Agents in worktrees** write state to the main checkout's `.issues/` by absolute path, through the CLI/MCP, never to their worktree's copy.

## Model and cost per run

Built with the runner, after the board lands.

- **Settings.** `config.yaml` gets a top-level `model` (and optional `effort`) as the default, and each column may override `model`, `effort` and `max_budget_usd`. The runner passes them as `claude -p --model --effort --max-budget-usd`.
- **Single-flow mode.** The column that triggers the run picks the model of the top-level session only. Subagents the flow spawns (for example poteto-mode workers) pick their own models.
- **Session id.** The runner generates the uuid and passes `--session-id`, so `run_started` records the session before the first token.
- **Recording.** The runner reads the `result` message from `--output-format stream-json` and appends one event per run segment (start, resume after unflag, each round):

  ```jsonl
  {"t":"…","type":"usage","model":"claude-opus-5-5","cost_usd":1.84,"input_tokens":412000,"output_tokens":18300,"duration_ms":242000}
  ```

  `run_started` also records the requested `model`. The fold sums `cost_usd` per ticket, per round and per model.
- **Display.** Card footer shows model and total cost (`opus · $3.12`). The side panel breaks cost down by round and model. The board header shows the total for visible tickets.
- **Caveats.** `total_cost_usd` is Claude Code's estimate at API prices. On a subscription plan it is not what you are billed. Manual tickets and sessions the user runs by hand record no usage in V1.

## Stack

TypeScript end to end. Node server with a file watcher, React board, MCP via the official TS SDK. One package ships the CLI, MCP server and board server. A Claude Code plugin ships the setup skill and registers the MCP server.
