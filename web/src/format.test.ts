import assert from "node:assert/strict";
import { test } from "node:test";
import { describeEvent, spend } from "./format.ts";
import type { JobDto, PhaseName } from "./model.ts";

const T = "2026-12-01T10:00:00.000Z";

function job(total: number, model?: string): JobDto {
  return { status: "idle", round: 1, cost: { total, byRound: [], byModel: [] }, reviews: [], activity: [], ...(model === undefined ? {} : { model }) };
}

test("the card shows the short model name and the total once a run has cost something", () => {
  assert.equal(spend(job(3.12, "claude-opus-5-5")), "opus · $3.12");
  assert.equal(spend(job(0.5, "claude-sonnet-4-5-20250929")), "sonnet · $0.50");
  assert.equal(spend(job(1, "my-local-model")), "my-local-model · $1.00");
  assert.equal(spend(job(0.004)), "<$0.01");
  assert.equal(spend(job(0, "claude-opus-5-5")), undefined);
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
