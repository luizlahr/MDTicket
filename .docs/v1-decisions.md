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

## Risk, reviews and delivery

Settled on 2026-12-01, after the first live runs.

### Fixed tail columns

Every board ends with two columns the user cannot remove or reorder: `need-human` ("Waiting for a human decision; its pull request stays open") and `done`. `config.yaml` lists only the user's columns; the parser appends the two, and accepts them in the list only as the last two, to customize their descriptions. The setup skill shows them in the draft as locked.

### Risk rating

The first run of a ticket, in the intake column, rates the risk before it changes anything, with `mdticket rate <id> <level> --note "why"` or the `rate` MCP tool. The event is `{"type":"rated","risk":"high","note":"…"}`, and the fold keeps the latest one. Levels, adapted from the factory intake and approver agents:

| Risk | Meaning |
| --- | --- |
| low | Contained change, easy to verify, nothing sensitive |
| medium | Several files or behaviours, or shared code |
| high | Data, money, auth, permissions, migrations, concurrency, CI/deploy config, new dependencies, on-disk formats, or anything hard to undo |
| extreme | Production data or infrastructure, security boundaries, irreversible or bulk destructive changes |

A ticket that finishes without a rating counts as `high`.

### Reviews

`config.yaml` gets `reviews` (default `[{name: code}]`, each with optional `instructions`) and `max_rounds` (default 3). After the work is committed, the agent runs every review as an independent subagent with fresh context and records `review_set` and one `review_result` per review. When any review fails, it records `round_started`, fixes the findings, commits, and reruns the reviews. A run that still fails after `max_rounds` finishes as `failed`. Cards show one badge row per round (R1, R2…); the side panel shows each round's results with notes.

### Delivery

When a run finishes with `success` in the last agent column (the intake column in single-flow mode, the last column with a skill in per-phase mode), the runner delivers the ticket instead of auto-advancing it:

1. Push `mdticket/<ID>` and open a pull request (`gh pr create`, title `<ID>: <title>`, body with the risk, the rating note and the final round's reviews). Event `pr_opened {url, number}`.
2. `low` or `medium`: remove the worktree, `gh pr merge --squash --delete-branch`, event `merged`, move the ticket to `done`.
3. `high`, `extreme` or unrated: move to `need-human`, leaving the pull request open for a human to merge or close.

Any delivery step that fails (no GitHub remote, `gh` missing or signed out, push rejected, merge conflict or required checks) moves the ticket to `need-human` with a note saying why. Delivery is idempotent: it skips steps whose events already exist, and the runner resumes unfinished deliveries on start. Entering `done` removes the ticket's worktree when it has no uncommitted changes.

Agents may `git add` and `git commit` in their worktree (pre-approved); they never push. Pushing, opening and merging pull requests belong to the runner.

### One board per project

`mdticket serve` writes `.issues/.jobs/board.json` (`pid`, `url`). A second `serve` on the same project finds a live board there, prints its URL and exits 0. A stale file (dead pid or no answer) is replaced.

### Queued status

The runner's queue (triggered tickets waiting for a slot under `max_parallel`) is part of the board snapshot. A queued ticket shows a hollow blue ring and `queued · 2nd in line`.

## Checks gate

Settled on 2026-12-01. Nothing merges, and no pull request opens, until the project's own checks pass.

### The script

`.issues/checks.sh` is a plain shell script owned by the user: lint, typecheck, tests, build, anything. Exit 0 passes; any other exit fails. Setup writes a first version from the project's scripts (`package.json`, `Makefile`, `justfile`, `pyproject.toml`), with a header comment telling the user to edit it. The runner runs it with `sh .issues/checks.sh` from the ticket's worktree root, so it needs no executable bit, with `MDTICKET_TICKET` (the id) and `MDTICKET_BASE` (the base branch) in the environment. `config.yaml` gets `checks_timeout_minutes` (default 15); a timeout fails the checks. A project without the file skips the gate, and delivery records a note saying so.

### Where it runs

In delivery, before the pull request opens, for every risk level:

1. Sync: `git fetch origin <base>` and merge `origin/<base>` into the ticket branch in its worktree, so checks test what will merge. A conflict aborts the merge and counts as a failed check whose output lists the conflicting files.
2. Run `checks.sh`. The full output goes to `.issues/.jobs/<ID>.checks.log`.
3. Pass: event `{"type":"checks","status":"success"}`, then open the pull request and route by risk as before.

### Rework on failure

Event `{"type":"checks","status":"failed","note":"<first line>"}`. When the ticket has rounds left (`max_rounds`), the runner records `round_started` and resumes the same Claude session (`claude --resume`) with a prompt carrying the last 80 lines of output and the log path: fix it, commit, finish again. The next success goes through delivery again. Out of rounds, the run finishes `failed` with the checks note and the ticket stays in its column, red.

The agent's prompt also tells it to run `.issues/checks.sh` itself before finishing, as a shortcut. The runner's run is the gate.

### Display

The checks result is a badge named `checks` in its round's row on the card, next to the reviews, and in the panel's review history with its note.
