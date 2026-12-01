import assert from "node:assert/strict";
import { test } from "node:test";
import { describeEvent, footerStatus, ordinal, prLabel, spend } from "./format.ts";
import type { JobDto, PhaseName, RunStatus, TicketDto, TicketId } from "./model.ts";
import { cardStatus, queuePositions } from "./status.ts";

const T = "2026-12-01T10:00:00.000Z";
const NOW = Date.parse(T);

function job(total: number, model?: string): JobDto {
  return { status: "idle", round: 1, cost: { total, byRound: [], byModel: [] }, reviews: [], activity: [], ...(model === undefined ? {} : { model }) };
}

function ticket(status: RunStatus): TicketDto {
  return {
    meta: {
      id: "MDT-1" as TicketId,
      title: "Rate-limit the public API",
      kind: "task",
      phase: "todo" as PhaseName,
      mode: "agent",
      labels: [],
      depends_on: [],
      created: T,
      updated: T,
    },
    body: "",
    mtimeMs: NOW,
    job: { ...job(0), status },
    blockedBy: [],
  };
}

test("the card shows the short model name and the total once a run has cost something", () => {
  assert.equal(spend(job(3.12, "claude-opus-5-5")), "opus · $3.12");
  assert.equal(spend(job(0.5, "claude-sonnet-4-5-20250929")), "sonnet · $0.50");
  assert.equal(spend(job(1, "my-local-model")), "my-local-model · $1.00");
  assert.equal(spend(job(0.004)), "<$0.01");
  assert.equal(spend(job(0, "claude-opus-5-5")), undefined);
});

test("a waiting ticket keeps its place in line while an idle one reads as queued", () => {
  const queue = queuePositions(["MDT-9", "MDT-1", "MDT-4"] as TicketId[]);
  assert.deepEqual(cardStatus("idle", queue.get("MDT-1" as TicketId)), { state: "queued", place: 2 });
  assert.deepEqual(cardStatus("idle", queue.get("MDT-7" as TicketId)), { state: "idle" });
  assert.deepEqual(cardStatus("working", queue.get("MDT-1" as TicketId)), { state: "working" });
  assert.deepEqual(cardStatus("waiting", queue.get("MDT-9" as TicketId)), { state: "waiting" });
});

test("the card says where a queued ticket sits in line", () => {
  const queued = (place: number) => footerStatus(ticket("idle"), NOW, { state: "queued", place });
  assert.deepEqual(queued(1), { text: "queued · 1st in line", tone: "blue" });
  assert.deepEqual(queued(2), { text: "queued · 2nd in line", tone: "blue" });
  assert.deepEqual(queued(3), { text: "queued · 3rd in line", tone: "blue" });
  assert.deepEqual(queued(4), { text: "queued · 4th in line", tone: "blue" });
  assert.equal(footerStatus(ticket("idle"), NOW, { state: "idle" }).text, "updated just now");
});

test("ordinals read naturally past ten", () => {
  assert.deepEqual([11, 12, 13, 21, 22, 23, 101, 112].map(ordinal), ["11th", "12th", "13th", "21st", "22nd", "23rd", "101st", "112th"]);
});

test("a pull request shows its number and whether it landed", () => {
  assert.equal(prLabel({ url: "https://github.com/o/r/pull/12", number: 12, merged: false }), "#12 open");
  assert.equal(prLabel({ url: "https://github.com/o/r/pull/12", number: 12, merged: true }), "#12 merged");
});

test("activity describes moves, resumes and usage", () => {
  assert.equal(describeEvent({ type: "moved", t: T, from: "todo" as PhaseName, to: "review" as PhaseName, by: "auto-advance" }), "Moved from todo to review (auto-advance)");
  assert.equal(describeEvent({ type: "run_resumed", t: T, session: "s1" }), "Run resumed");
  assert.equal(
    describeEvent({ type: "run_started", t: T, flow: "/plan", phase: "plan" as PhaseName, model: "sonnet" }),
    "Run started in plan with /plan on sonnet",
  );
  assert.equal(
    describeEvent({ type: "usage", t: T, cost_usd: 1.84, model: "claude-opus-5-5", input_tokens: 412_000, output_tokens: 18_300, duration_ms: 242_000 }),
    "Used $1.84 on claude-opus-5-5 · 412k in, 18k out · 4m 2s",
  );
});
