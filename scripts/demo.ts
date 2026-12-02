import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { moveTicket } from "../src/core/board.ts";
import { parseConfig } from "../src/core/config.ts";
import { initProject } from "../src/core/init.ts";
import { appendEvent, type JobEventInput } from "../src/core/jobs.ts";
import { isErrnoCode } from "../src/core/parse.ts";
import { createTicket, parseTicketId, updateTicket, type NewTicket } from "../src/core/ticket.ts";
import type { IssuesRoot, TicketId } from "../src/core/types.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";

const CONFIG = parseConfig({
  prefix: "MDT",
  intake: "todo",
  flow: { mode: "single", command: "/poteto-mode" },
  columns: [
    { name: "backlog", description: "Captured, not ready to work on" },
    { name: "todo", description: "Ready for an agent; moving a ticket here starts the flow" },
    { name: "done", description: "Merged" },
  ],
  reviews: [{ name: "security", instructions: "Look for auth, data and injection holes" }, { name: "api" }, { name: "quality" }],
  max_rounds: 3,
  max_parallel: 2,
});

const RATE_LIMIT_BODY = `
## Description

Public endpoints have no rate limit, so one client can exhaust the worker pool.

### Goal

Limit each API key to 100 requests per minute and answer 429 with \`Retry-After\`.

## Acceptance criteria

- [x] Token bucket per API key
- [ ] 429 responses carry \`Retry-After\`
- [ ] Limits configurable per plan

## Notes

See the [incident write-up](https://example.com/incidents/42) for the traffic pattern.
`;

interface Seed {
  readonly ticket: NewTicket;
  readonly phase?: string;
  readonly body?: string;
  readonly events?: readonly (readonly [minutesAgo: number, event: JobEventInput])[];
}

const SEEDS: readonly Seed[] = [
  {
    ticket: { title: "Write the onboarding guide for new contributors", labels: ["docs"], priority: "low" },
  },
  {
    ticket: { title: "Rate-limit the public API", labels: ["api", "security"], priority: "high" },
    phase: "todo",
    body: RATE_LIMIT_BODY,
    events: [
      [52, { type: "run_started", flow: "/poteto-mode", session: "5f0c2a9e", model: "opus" }],
      [51, { type: "rated", risk: "high", note: "Shared middleware on every public endpoint" }],
      [50, { type: "note", text: "Plan: token bucket per API key, stored in Redis" }],
      [30, { type: "review_set", reviews: ["security", "api", "quality"] }],
      [26, { type: "review_result", review: "security", status: "success" }],
      [24, { type: "review_result", review: "api", status: "failed", note: "No test covers the 429 response" }],
      [23, { type: "review_result", review: "quality", status: "success" }],
      [22, { type: "round_started" }],
      [21, { type: "usage", cost_usd: 2.4, model: "claude-opus-5-5", models: { "claude-opus-5-5": 2.1, "claude-haiku-4-5": 0.3 }, input_tokens: 412_000, output_tokens: 18_300, duration_ms: 242_000 }],
      [4, { type: "review_set", reviews: ["security", "api", "quality"] }],
      [3, { type: "review_result", review: "security", status: "success" }],
      [1, { type: "review_result", review: "api", status: "running" }],
    ],
  },
  {
    ticket: { title: "Pick a job queue library", kind: "spike", labels: ["backend"] },
    phase: "todo",
    events: [
      [130, { type: "run_started", flow: "/poteto-mode", session: "9b41d7c3", model: "sonnet" }],
      [129, { type: "rated", risk: "medium", note: "A new dependency, but behind one interface" }],
      [118, { type: "note", text: "Compared BullMQ, pg-boss and Graphile Worker" }],
      [110, { type: "usage", cost_usd: 0.42, model: "claude-sonnet-4-5", input_tokens: 96_000, output_tokens: 7_100, duration_ms: 88_000 }],
      [104, { type: "flagged", note: "Two libraries fit: pg-boss keeps us on Postgres, BullMQ needs Redis. Which one?" }],
    ],
  },
  {
    ticket: { title: "Drop the legacy sessions table", kind: "bug", labels: ["auth", "migration"], priority: "high" },
    phase: "todo",
    events: [
      [190, { type: "run_started", flow: "/poteto-mode", session: "e17a0b55", model: "opus" }],
      [189, { type: "rated", risk: "extreme", note: "Deletes production rows and cannot be undone" }],
      [170, { type: "review_set", reviews: ["security", "quality"] }],
      [160, { type: "review_result", review: "security", status: "failed", note: "The migration has no reversal" }],
      [158, { type: "review_result", review: "quality", status: "success" }],
      [152, { type: "usage", cost_usd: 1.18, model: "claude-opus-5-5", input_tokens: 204_000, output_tokens: 9_400, duration_ms: 171_000 }],
      [150, { type: "run_finished", status: "failed", note: "3 of 128 tests fail in auth/session.test.ts" }],
    ],
  },
  {
    ticket: { title: "Add request ids to server logs", labels: ["observability"] },
    phase: "need-human",
    events: [
      [75, { type: "run_started", flow: "/poteto-mode", session: "c03f9e12", model: "opus" }],
      [74, { type: "rated", risk: "high", note: "Changes the shape of every log line" }],
      [60, { type: "review_set", reviews: ["security", "api", "quality"] }],
      [48, { type: "review_result", review: "security", status: "success" }],
      [47, { type: "review_result", review: "api", status: "success" }],
      [46, { type: "review_result", review: "quality", status: "success" }],
      [44, { type: "usage", cost_usd: 0.86, model: "claude-opus-5-5", models: { "claude-opus-5-5": 0.74, "claude-sonnet-4-5": 0.12 }, input_tokens: 151_000, output_tokens: 6_200, duration_ms: 132_000 }],
      [42, { type: "run_finished", status: "success", note: "Request ids on every log line" }],
      [40, { type: "checks", status: "failed", note: ".issues/checks.sh failed (exit 1): 3 of 214 tests fail in log/format.test.ts" }],
      [39, { type: "round_started" }],
      [38, { type: "run_resumed", session: "c03f9e12" }],
      [34, { type: "note", text: "The three failures asserted the old log shape; updated them and reran the checks" }],
      [30, { type: "review_set", reviews: ["security", "api", "quality"] }],
      [27, { type: "review_result", review: "security", status: "success" }],
      [26, { type: "review_result", review: "api", status: "success" }],
      [25, { type: "review_result", review: "quality", status: "success" }],
      [23, { type: "usage", cost_usd: 0.31, model: "claude-opus-5-5", input_tokens: 64_000, output_tokens: 2_800, duration_ms: 58_000 }],
      [22, { type: "run_finished", status: "success", note: "Request ids on every log line" }],
      [20, { type: "checks", status: "success" }],
      [19, { type: "pr_opened", url: "https://github.com/acme/app/pull/412", number: 412 }],
      [19, { type: "note", text: "delivery: high (changes the shape of every log line) risk, so a human merges or closes https://github.com/acme/app/pull/412" }],
    ],
  },
  {
    ticket: { title: "Cache the settings lookup", labels: ["performance"] },
    phase: "todo",
  },
  {
    ticket: { title: "Retry failed webhooks with backoff", labels: ["backend"], depends_on: [parseTicketId("MDT-3")] },
    phase: "todo",
  },
  {
    ticket: { title: "Rotate the production database password", mode: "manual", labels: ["ops"], priority: "high" },
    phase: "todo",
  },
  {
    ticket: { title: "Run CI on every pull request", labels: ["ci"] },
    phase: "done",
    events: [
      [2900, { type: "run_started", flow: "/poteto-mode", session: "71aa4c08", model: "haiku" }],
      [2899, { type: "rated", risk: "low", note: "One workflow file" }],
      [2880, { type: "review_set", reviews: ["security", "api", "quality"] }],
      [2878, { type: "review_result", review: "security", status: "success" }],
      [2877, { type: "review_result", review: "api", status: "success" }],
      [2876, { type: "review_result", review: "quality", status: "success" }],
      [2870, { type: "usage", cost_usd: 0.11, model: "claude-haiku-4-5", input_tokens: 38_000, output_tokens: 2_400, duration_ms: 41_000 }],
      [2865, { type: "run_finished", status: "success" }],
      [2864, { type: "pr_opened", url: "https://github.com/acme/app/pull/388", number: 388 }],
      [2860, { type: "merged" }],
    ],
  },
];

/** The ticket the demo board shows as waiting for a run slot. */
const QUEUED = parseTicketId("MDT-6");

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

export async function seedDemo(dir: string): Promise<IssuesRoot> {
  const { root } = await initProject(dir, CONFIG);
  for (const seed of SEEDS) {
    const { meta } = await createTicket(root, seed.ticket);
    if (seed.phase !== undefined) await moveTicket(root, meta.id, seed.phase);
    if (seed.body !== undefined) await updateTicket(root, meta.id, { body: seed.body });
    for (const [ago, event] of seed.events ?? []) await appendEvent(root, meta.id, { ...event, t: minutesAgo(ago) });
  }
  return root;
}

export async function demoDir(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "mdticket-demo-")));
}

async function listen(root: IssuesRoot, port: number): Promise<RunningServer> {
  const queue = (): TicketId[] => [QUEUED];
  try {
    return await startServer({ root, port, queue });
  } catch (error) {
    if (!isErrnoCode(error, "EADDRINUSE")) throw error;
    return startServer({ root, port: 0, queue });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { port: { type: "string", default: "4317" } } });
  const dir = await demoDir();
  const root = await seedDemo(dir);
  const { url } = await listen(root, Number(values.port));
  const cli = relative(process.cwd(), fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)));
  process.stdout.write(
    [
      `Demo board: ${url}`,
      `Project:    ${dir}`,
      "",
      "Change it from another terminal and watch the board update:",
      `  MDTICKET_ROOT=${root} node ${cli} flag MDT-2 "Which burst size should we allow?"`,
      `  MDTICKET_ROOT=${root} node ${cli} finish MDT-2 success`,
      "",
    ].join("\n"),
  );
}
