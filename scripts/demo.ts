import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { moveTicket, recordEvent } from "../src/core/board.ts";
import { parseConfig } from "../src/core/config.ts";
import { initProject } from "../src/core/init.ts";
import { appendEvent, type JobEventInput } from "../src/core/jobs.ts";
import { isErrnoCode } from "../src/core/parse.ts";
import { createTicket, parseTicketId, updateTicket, type NewTicket } from "../src/core/ticket.ts";
import type { IssuesRoot } from "../src/core/types.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";

const CONFIG = parseConfig({
  prefix: "MDT",
  intake: "todo",
  flow: { mode: "single", command: "/poteto-mode" },
  columns: [
    { name: "backlog", description: "Captured, not ready to work on" },
    { name: "todo", description: "Ready for an agent; moving a ticket here starts the flow" },
    { name: "review", description: "Agent finished, waiting for a human review" },
    { name: "done", description: "Accepted and merged" },
  ],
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
  readonly finish?: JobEventInput;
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
      [52, { type: "run_started", flow: "/poteto-mode", session: "5f0c2a9e" }],
      [50, { type: "note", text: "Plan: token bucket per API key, stored in Redis" }],
      [30, { type: "review_set", reviews: ["security", "api", "quality"] }],
      [26, { type: "review_result", review: "security", status: "success" }],
      [24, { type: "review_result", review: "api", status: "failed", note: "No test covers the 429 response" }],
      [23, { type: "review_result", review: "quality", status: "success" }],
      [22, { type: "round_started" }],
      [4, { type: "review_set", reviews: ["security", "api", "quality"] }],
      [3, { type: "review_result", review: "security", status: "success" }],
      [1, { type: "review_result", review: "api", status: "running" }],
    ],
  },
  {
    ticket: { title: "Pick a job queue library", kind: "spike", labels: ["backend"] },
    phase: "todo",
    events: [
      [130, { type: "run_started", flow: "/poteto-mode", session: "9b41d7c3" }],
      [118, { type: "note", text: "Compared BullMQ, pg-boss and Graphile Worker" }],
      [104, { type: "flagged", note: "Two libraries fit: pg-boss keeps us on Postgres, BullMQ needs Redis. Which one?" }],
    ],
  },
  {
    ticket: { title: "Move sessions to signed cookies", kind: "bug", labels: ["auth"] },
    phase: "todo",
    events: [
      [190, { type: "run_started", flow: "/poteto-mode", session: "e17a0b55" }],
      [170, { type: "review_set", reviews: ["security", "quality"] }],
      [160, { type: "review_result", review: "security", status: "failed", note: "Cookie is missing SameSite" }],
      [158, { type: "review_result", review: "quality", status: "success" }],
      [150, { type: "run_finished", status: "failed", note: "3 of 128 tests fail in auth/session.test.ts" }],
    ],
  },
  {
    ticket: { title: "Add request ids to server logs", labels: ["observability"] },
    phase: "todo",
    events: [
      [75, { type: "run_started", flow: "/poteto-mode", session: "c03f9e12" }],
      [60, { type: "review_set", reviews: ["quality"] }],
      [48, { type: "review_result", review: "quality", status: "success" }],
    ],
    finish: { type: "run_finished", status: "success", note: "Request ids on every log line" },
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
      [2900, { type: "run_started", flow: "/poteto-mode", session: "71aa4c08" }],
      [2860, { type: "run_finished", status: "success" }],
    ],
  },
];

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
    if (seed.finish !== undefined) await recordEvent(root, meta.id, seed.finish);
  }
  return root;
}

export async function demoDir(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "mdticket-demo-")));
}

async function listen(root: IssuesRoot, port: number): Promise<RunningServer> {
  try {
    return await startServer({ root, port });
  } catch (error) {
    if (!isErrnoCode(error, "EADDRINUSE")) throw error;
    return startServer({ root, port: 0 });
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
