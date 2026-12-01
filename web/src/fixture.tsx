import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Board } from "./Board.tsx";
import type { BoardDto, JobDto, PhaseName, TicketDto, TicketId, TicketKind, TicketMode } from "./model.ts";
import { queuePositions } from "./status.ts";
import { TicketPanel } from "./TicketPanel.tsx";
import "./styles.css";

const id = (raw: string) => raw as TicketId;
const phase = (raw: string) => raw as PhaseName;

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const CONFIG: BoardDto["config"] = {
  prefix: "MDT",
  intake: phase("todo"),
  flow: { mode: "single", command: "/poteto-mode" },
  columns: [
    { name: phase("backlog"), description: "Captured, not ready to work on" },
    { name: phase("todo"), description: "Ready for an agent; moving a ticket here starts the flow" },
    { name: phase("review"), description: "Agent finished, waiting for a human review" },
    { name: phase("need-human"), description: "Waiting for a human decision" },
    { name: phase("done"), description: "Accepted and merged" },
  ],
  reviews: [{ name: "security" }, { name: "api" }, { name: "quality" }],
  max_rounds: 3,
  checks_timeout_minutes: 15,
  max_parallel: 2,
  permission_mode: "acceptEdits",
};

interface Extra {
  readonly kind?: TicketKind;
  readonly mode?: TicketMode;
  readonly labels?: readonly string[];
  readonly priority?: string;
  readonly minutes?: number;
}

function meta(raw: string, title: string, at: string, extra: Extra = {}): TicketDto["meta"] {
  return {
    id: id(raw),
    title,
    kind: extra.kind ?? "task",
    phase: phase(at),
    mode: extra.mode ?? "agent",
    labels: extra.labels ?? [],
    depends_on: [],
    created: ago(600),
    updated: ago(extra.minutes ?? 12),
    ...(extra.priority === undefined ? {} : { priority: extra.priority }),
  };
}

const IDLE: JobDto = {
  status: "idle",
  round: 0,
  cost: { total: 0, byRound: [], byModel: [] },
  reviews: [],
  activity: [{ type: "moved", t: ago(12), from: phase("backlog"), to: phase("todo") }],
};

function ticket(m: TicketDto["meta"], job: JobDto, blockedBy: readonly TicketId[] = []): TicketDto {
  return { meta: m, body: "## Description\n\nA fixture ticket.\n", mtimeMs: NOW, job, blockedBy };
}

const TICKETS: readonly TicketDto[] = [
  ticket(meta("MDT-1", "Write the onboarding guide for new contributors", "backlog", { labels: ["docs"], priority: "low", minutes: 300 }), IDLE),
  ticket(
    meta("MDT-2", "Rate-limit the public API", "todo", { labels: ["api", "security"], priority: "high", minutes: 4 }),
    {
      ...IDLE,
      status: "working",
      round: 2,
      session: "5f0c2a9e-7d31-4b8a-9c0e-2a1b3c4d5e6f",
      flow: "/poteto-mode",
      model: "claude-opus-5-5",
      risk: { level: "high", note: "Touches auth middleware and adds a Redis dependency" },
      cost: {
        total: 3.12,
        byRound: [{ round: 1, cost_usd: 2.04 }, { round: 2, cost_usd: 1.08 }],
        byModel: [{ model: "claude-opus-5-5", cost_usd: 3.12 }],
      },
      reviews: [
        {
          round: 1,
          reviews: [
            { name: "security", status: "success" },
            { name: "api", status: "failed", note: "No test covers the 429 response" },
            { name: "quality", status: "success" },
          ],
          checks: { status: "failed", note: "3 of 128 tests fail in api/limit.test.ts" },
        },
        {
          round: 2,
          reviews: [
            { name: "security", status: "success" },
            { name: "api", status: "running" },
            { name: "quality", status: "pending" },
          ],
        },
      ],
      activity: [
        { type: "review_result", t: ago(3), review: "security", status: "success" },
        { type: "round_started", t: ago(6) },
        { type: "rated", t: ago(50), risk: "high", note: "Touches auth middleware and adds a Redis dependency" },
        { type: "run_started", t: ago(52), flow: "/poteto-mode", session: "5f0c2a9e", model: "claude-opus-5-5" },
      ],
    },
  ),
  ticket(meta("MDT-3", "Pick a job queue library", "todo", { kind: "spike", labels: ["backend"], minutes: 104 }), {
    ...IDLE,
    status: "waiting",
    round: 1,
    model: "claude-sonnet-4-5",
    statusNote: "Two libraries fit: pg-boss keeps us on Postgres, BullMQ needs Redis. Which one?",
    risk: { level: "medium", note: "A new dependency either way" },
    cost: { total: 0.42, byRound: [], byModel: [] },
  }),
  ticket(meta("MDT-5", "Retry failed webhooks with backoff", "todo", { labels: ["backend"], minutes: 20 }), {
    ...IDLE,
    risk: { level: "low", note: "Contained to the webhook worker" },
  }),
  ticket(meta("MDT-9", "Cache the search index", "todo", { minutes: 30 }), IDLE),
  ticket(meta("MDT-6", "Rotate the production database password", "todo", { mode: "manual", labels: ["ops"], priority: "high", minutes: 90 }), {
    ...IDLE,
    risk: { level: "extreme", note: "Production credentials; a bad rotation locks every service out" },
  }),
  ticket(meta("MDT-4", "Add request ids to server logs", "review", { labels: ["observability"], minutes: 40 }), {
    ...IDLE,
    status: "success",
    round: 1,
    model: "claude-sonnet-4-5",
    statusNote: "Request ids on every log line",
    risk: { level: "low" },
    pr: { url: "https://github.com/luizlahr/MDTicket/pull/12", number: 12, merged: false },
    cost: { total: 0.86, byRound: [{ round: 1, cost_usd: 0.86 }], byModel: [{ model: "claude-sonnet-4-5", cost_usd: 0.86 }] },
    reviews: [{ round: 1, reviews: [{ name: "quality", status: "success", note: "Covered by the logger test" }] }],
  }),
  ticket(meta("MDT-7", "Move sessions to signed cookies", "need-human", { kind: "bug", labels: ["auth"], minutes: 65 }), {
    ...IDLE,
    status: "success",
    round: 2,
    model: "claude-opus-5-5",
    statusNote: "High risk, so a human merges this one",
    risk: { level: "high", note: "Changes how every session is signed" },
    pr: { url: "https://github.com/luizlahr/MDTicket/pull/14", number: 14, merged: false },
    cost: {
      total: 5.4,
      byRound: [{ round: 1, cost_usd: 3.2 }, { round: 2, cost_usd: 2.2 }],
      byModel: [{ model: "claude-opus-5-5", cost_usd: 5.4 }],
    },
    reviews: [
      {
        round: 1,
        reviews: [
          { name: "security", status: "failed", note: "Cookie is missing SameSite" },
          { name: "quality", status: "success" },
        ],
      },
      { round: 2, reviews: [{ name: "security", status: "success" }, { name: "quality", status: "success" }] },
    ],
  }),
  ticket(meta("MDT-8", "Run CI on every pull request", "done", { labels: ["ci"], minutes: 2860 }), {
    ...IDLE,
    status: "success",
    round: 1,
    model: "claude-sonnet-4-5",
    risk: { level: "medium" },
    pr: { url: "https://github.com/luizlahr/MDTicket/pull/9", number: 9, merged: true },
    cost: { total: 1.2, byRound: [], byModel: [] },
  }),
];

const BOARD: BoardDto = {
  config: CONFIG,
  tickets: TICKETS,
  invalid: [],
  queue: [id("MDT-5"), id("MDT-9"), id("MDT-3")],
};

function opened(): TicketId | undefined {
  const hash = window.location.hash.slice(1);
  if (hash === "none") return undefined;
  return id(hash === "" ? "MDT-2" : hash);
}

function Fixture() {
  const [selected, setSelected] = useState<TicketId | undefined>(opened);
  const queue = queuePositions(BOARD.queue);
  const noop = () => undefined;
  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">MDTicket</span>
        <span className="topbar-meta">MDT</span>
        <span className="topbar-meta">Flow /poteto-mode</span>
        <span className="spacer" />
        <span className="topbar-meta">1 working · 1 waiting on you</span>
        <span className="topbar-meta">$11.00 spent</span>
        <span className="connection" data-state="live">
          Live
        </span>
      </header>
      <main className="workspace">
        <Board
          board={BOARD}
          now={NOW}
          queue={queue}
          onOpen={setSelected}
          onUnflag={noop}
          onStop={noop}
          onMove={noop}
          onCreated={noop}
          onError={noop}
        />
        {selected === undefined ? null : (
          <TicketPanel
            id={selected}
            ticket={TICKETS.find((t) => t.meta.id === selected)}
            ticketIds={TICKETS.map((t) => t.meta.id)}
            now={NOW}
            queued={queue.get(selected)}
            onClose={() => setSelected(undefined)}
            onStop={noop}
          />
        )}
      </main>
    </div>
  );
}

const container = document.getElementById("root");
if (container === null) throw new Error("fixture.html has no #root element");
createRoot(container).render(<Fixture />);
