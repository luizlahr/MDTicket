import assert from "node:assert/strict";
import { test } from "node:test";
import { loadBoard } from "../core/board.ts";
import { appendEvent } from "../core/jobs.ts";
import { createTicket, parseTicketId, updateTicket } from "../core/ticket.ts";
import { tempProject } from "../test/project.ts";
import { ACTIVITY_LIMIT, toDto, type TicketDto } from "./dto.ts";

const MDT1 = parseTicketId("MDT-1");
const MDT2 = parseTicketId("MDT-2");

function find(tickets: readonly TicketDto[], id: string): TicketDto {
  const ticket = tickets.find((t) => t.meta.id === id);
  assert.ok(ticket, `${id} is on the board`);
  return ticket;
}

test("toDto is plain JSON with reviews per round, newest activity first, and no file paths", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "Reviewed" });
  await appendEvent(root, MDT1, { type: "run_started", flow: "/poteto-mode", session: "s1", t: "2026-01-01T00:00:00.000Z" });
  await appendEvent(root, MDT1, { type: "review_set", reviews: ["api", "security"], t: "2026-01-01T00:01:00.000Z" });
  await appendEvent(root, MDT1, { type: "review_result", review: "api", status: "failed", note: "no 401 test", t: "2026-01-01T00:02:00.000Z" });
  await appendEvent(root, MDT1, { type: "round_started", t: "2026-01-01T00:03:00.000Z" });
  await appendEvent(root, MDT1, { type: "review_set", reviews: ["api"], t: "2026-01-01T00:04:00.000Z" });

  const dto = toDto(await loadBoard(root));

  assert.deepEqual(JSON.parse(JSON.stringify(dto)), dto);
  const ticket = find(dto.tickets, "MDT-1");
  assert.equal("path" in ticket, false);
  assert.deepEqual(ticket.job, {
    status: "working",
    round: 2,
    session: "s1",
    flow: "/poteto-mode",
    cost: { total: 0, byRound: [], byModel: [] },
    reviews: [
      {
        round: 1,
        reviews: [
          { name: "api", status: "failed", note: "no 401 test" },
          { name: "security", status: "pending" },
        ],
      },
      { round: 2, reviews: [{ name: "api", status: "pending" }] },
    ],
    activity: [
      { type: "review_set", reviews: ["api"], t: "2026-01-01T00:04:00.000Z" },
      { type: "round_started", t: "2026-01-01T00:03:00.000Z" },
      { type: "review_result", review: "api", status: "failed", note: "no 401 test", t: "2026-01-01T00:02:00.000Z" },
      { type: "review_set", reviews: ["api", "security"], t: "2026-01-01T00:01:00.000Z" },
      { type: "run_started", flow: "/poteto-mode", session: "s1", t: "2026-01-01T00:00:00.000Z" },
    ],
  });
});

test("the risk, the pull request and the run queue reach the board as they are", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "Delivered" });
  await createTicket(root, { title: "Waiting for a slot" });
  await appendEvent(root, MDT1, { type: "run_started", flow: "/poteto-mode" });
  await appendEvent(root, MDT1, { type: "rated", risk: "low", note: "one file" });
  await appendEvent(root, MDT1, { type: "run_finished", status: "success" });
  await appendEvent(root, MDT1, { type: "pr_opened", url: "https://github.com/acme/app/pull/12", number: 12 });

  const open = toDto(await loadBoard(root), [MDT2]);
  await appendEvent(root, MDT1, { type: "merged" });
  const merged = toDto(await loadBoard(root));

  assert.deepEqual(open.queue, [MDT2]);
  assert.deepEqual(merged.queue, []);
  assert.deepEqual(find(open.tickets, "MDT-1").job.risk, { level: "low", note: "one file" });
  assert.deepEqual(find(open.tickets, "MDT-1").job.pr, { url: "https://github.com/acme/app/pull/12", number: 12, merged: false });
  assert.equal(find(merged.tickets, "MDT-1").job.pr?.merged, true);
  assert.equal("risk" in find(open.tickets, "MDT-2").job, false);
  assert.equal("pr" in find(open.tickets, "MDT-2").job, false);
});

test("the checks result rides in its round's review row, even in a round with no reviews", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "Checked" });
  await appendEvent(root, MDT1, { type: "run_started", flow: "/poteto-mode" });
  await appendEvent(root, MDT1, { type: "review_set", reviews: ["code"] });
  await appendEvent(root, MDT1, { type: "review_result", review: "code", status: "success" });
  await appendEvent(root, MDT1, { type: "checks", status: "failed", note: "npm test: 2 failures" });
  await appendEvent(root, MDT1, { type: "round_started" });
  await appendEvent(root, MDT1, { type: "checks", status: "success" });

  const { job } = find(toDto(await loadBoard(root)).tickets, "MDT-1");

  assert.deepEqual(job.reviews, [
    { round: 1, reviews: [{ name: "code", status: "success" }], checks: { status: "failed", note: "npm test: 2 failures" } },
    { round: 2, reviews: [], checks: { status: "success" } },
  ]);
});

test("activity keeps only the most recent events", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "Chatty" });
  for (let i = 0; i < ACTIVITY_LIMIT + 5; i += 1) await appendEvent(root, MDT1, { type: "note", text: `note ${i}` });

  const { activity } = find(toDto(await loadBoard(root)).tickets, "MDT-1").job;
  const texts = activity.map((e) => (e.type === "note" ? e.text : e.type));

  assert.equal(texts.length, ACTIVITY_LIMIT);
  assert.equal(texts[0], `note ${ACTIVITY_LIMIT + 4}`);
  assert.equal(texts.at(-1), "note 5");
});

test("statusNote is the latest flag note while waiting and the finish note once finished", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "Flagged" });
  await createTicket(root, { title: "Failed" });
  await appendEvent(root, MDT1, { type: "run_started", flow: "/f" });
  await appendEvent(root, MDT1, { type: "flagged", note: "old question" });
  await appendEvent(root, MDT1, { type: "unflagged", by: "human" });
  await appendEvent(root, MDT1, { type: "flagged", note: "which queue library?" });
  await appendEvent(root, MDT1, { type: "note", text: "waiting" });
  await appendEvent(root, MDT2, { type: "run_started", flow: "/f" });
  await appendEvent(root, MDT2, { type: "run_finished", status: "failed", note: "3 tests red" });

  const before = toDto(await loadBoard(root));
  assert.equal(find(before.tickets, "MDT-1").job.statusNote, "which queue library?");
  assert.equal(find(before.tickets, "MDT-2").job.statusNote, "3 tests red");

  await appendEvent(root, MDT1, { type: "unflagged", by: "human" });
  await appendEvent(root, MDT2, { type: "round_started" });
  const after = toDto(await loadBoard(root));
  assert.equal("statusNote" in find(after.tickets, "MDT-1").job, false);
  assert.equal("statusNote" in find(after.tickets, "MDT-2").job, false);
});

test("tickets are ordered by rank, then by id number, with unranked tickets last", async () => {
  const { root } = await tempProject();
  for (let i = 1; i <= 11; i += 1) await createTicket(root, { title: `T${i}` });
  await updateTicket(root, parseTicketId("MDT-7"), { meta: { rank: 2 } });
  await updateTicket(root, parseTicketId("MDT-11"), { meta: { rank: 1 } });
  await updateTicket(root, MDT2, { meta: { rank: 2 } });

  const ids = toDto(await loadBoard(root)).tickets.map((t) => t.meta.id);

  assert.deepEqual(ids, ["MDT-11", "MDT-2", "MDT-7", "MDT-1", "MDT-3", "MDT-4", "MDT-5", "MDT-6", "MDT-8", "MDT-9", "MDT-10"]);
});

test("cost is listed by round in order and by model from the most expensive", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "Costly" });
  await appendEvent(root, MDT1, { type: "run_started", flow: "/f", model: "opus" });
  await appendEvent(root, MDT1, { type: "usage", cost_usd: 1.5, model: "claude-opus-5-5", models: { "claude-opus-5-5": 1.25, "claude-haiku-4-5": 0.25 } });
  await appendEvent(root, MDT1, { type: "round_started" });
  await appendEvent(root, MDT1, { type: "usage", cost_usd: 2, model: "claude-sonnet-4-5" });

  const { job } = find(toDto(await loadBoard(root)).tickets, "MDT-1");

  assert.equal(job.model, "claude-sonnet-4-5");
  assert.deepEqual(job.cost, {
    total: 3.5,
    byRound: [
      { round: 1, cost_usd: 1.5 },
      { round: 2, cost_usd: 2 },
    ],
    byModel: [
      { model: "claude-sonnet-4-5", cost_usd: 2 },
      { model: "claude-opus-5-5", cost_usd: 1.25 },
      { model: "claude-haiku-4-5", cost_usd: 0.25 },
    ],
  });
});
