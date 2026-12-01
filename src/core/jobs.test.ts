import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { tempProject } from "../test/project.ts";
import { appendEvent, fold, parseEvent, readEvents } from "./jobs.ts";
import { parseTicketId } from "./ticket.ts";
import type { JobEvent } from "./types.ts";

const MDT1 = parseTicketId("MDT-1");
const T = "2026-12-01T10:00:00.000Z";

function ev(type: string, fieldsJson: Record<string, unknown> = {}): JobEvent {
  return parseEvent({ type, ...fieldsJson }, T);
}

const start = (extra: Record<string, unknown> = {}) => ev("run_started", { flow: "/poteto-mode", ...extra });

test("appendEvent stamps t, keeps a given t, and reads back in order", async () => {
  const { root } = await tempProject();
  const before = Date.now();
  const stamped = await appendEvent(root, MDT1, { type: "run_started", flow: "/poteto-mode", session: "s1" });
  await appendEvent(root, MDT1, { type: "note", text: "hello", t: T });

  assert.ok(Date.parse(stamped.t) >= before - 1000);
  const events = await readEvents(root, MDT1);
  assert.deepEqual(events, [stamped, { type: "note", text: "hello", t: T }]);
  assert.deepEqual(await readEvents(root, parseTicketId("MDT-2")), []);
});

test("appendEvent ignores .jobs/ in .issues/.gitignore once, keeping existing lines", async () => {
  const { root } = await tempProject();
  await writeFile(join(root, ".gitignore"), "scratch");
  await appendEvent(root, MDT1, { type: "round_started" });
  await appendEvent(root, MDT1, { type: "round_started" });
  assert.equal(await readFile(join(root, ".gitignore"), "utf8"), "scratch\n.jobs/\n");
});

test("a torn last line is skipped and does not swallow the next event", async () => {
  const { root } = await tempProject();
  await appendEvent(root, MDT1, { type: "run_started", flow: "/f" });
  await appendFile(join(root, ".jobs", "MDT-1.jsonl"), '{"t":"2026-12-01T10:0');
  assert.deepEqual((await readEvents(root, MDT1)).map((e) => e.type), ["run_started"]);

  await appendEvent(root, MDT1, { type: "run_finished", status: "success" });
  assert.deepEqual((await readEvents(root, MDT1)).map((e) => e.type), ["run_started", "run_finished"]);
});

test("parseEvent validates against the event union", () => {
  assert.deepEqual(ev("flagged", { note: "pick a queue lib" }), { type: "flagged", t: T, note: "pick a queue lib" });
  assert.throws(() => ev("exploded"), { name: "MdtError", code: "invalid_event" });
  assert.throws(() => ev("run_started"), (error: unknown) => error instanceof Error && /flow/.test(error.message));
  assert.throws(() => ev("review_result", { review: "api", status: "meh" }), { code: "invalid_event" });
  assert.throws(() => parseEvent({ type: "round_started" }), { code: "invalid_event" });
  assert.throws(() => parseEvent([]), { code: "invalid_event" });
  assert.throws(() => ev("usage", { model: "opus" }), { code: "invalid_event" });
  assert.throws(() => ev("usage", { cost_usd: -1 }), { code: "invalid_event" });
  assert.throws(() => ev("usage", { cost_usd: 1, models: { opus: "1" } }), { code: "invalid_event" });
  assert.throws(() => ev("moved", { from: "todo" }), { code: "invalid_event" });
  assert.throws(() => ev("run_resumed"), { code: "invalid_event" });
  assert.deepEqual(ev("run_started", { flow: "/plan", phase: "todo", model: "opus" }), {
    type: "run_started",
    t: T,
    flow: "/plan",
    phase: "todo",
    model: "opus",
  });
});

const transitions: { name: string; events: JobEvent[]; status: string; round: number; session?: string }[] = [
  { name: "no events is idle at round 0", events: [], status: "idle", round: 0 },
  { name: "run_started works round 1", events: [start({ session: "s1" })], status: "working", round: 1, session: "s1" },
  { name: "round_started bumps the round", events: [start(), ev("round_started"), ev("round_started")], status: "working", round: 3 },
  { name: "flagged waits", events: [start(), ev("flagged", { note: "?" })], status: "waiting", round: 1 },
  {
    name: "unflagged resumes an unfinished run",
    events: [start(), ev("flagged", { note: "?" }), ev("unflagged", { by: "human" })],
    status: "working",
    round: 1,
  },
  {
    name: "unflagged after a finished run restores its result",
    events: [start(), ev("run_finished", { status: "success" }), ev("flagged", { note: "?" }), ev("unflagged", { by: "human" })],
    status: "success",
    round: 1,
  },
  {
    name: "a second flag still resumes the run",
    events: [start(), ev("flagged", { note: "a" }), ev("flagged", { note: "b" }), ev("unflagged", { by: "human" })],
    status: "working",
    round: 1,
  },
  {
    name: "a flag on an idle ticket clears back to idle",
    events: [ev("flagged", { note: "?" }), ev("unflagged", { by: "human" })],
    status: "idle",
    round: 0,
  },
  {
    name: "finishing while flagged ends the wait",
    events: [start(), ev("flagged", { note: "?" }), ev("run_finished", { status: "failed" })],
    status: "failed",
    round: 1,
  },
  {
    name: "a new run after a finish starts a new round and keeps the session",
    events: [start({ session: "s1" }), ev("run_finished", { status: "failed" }), start()],
    status: "working",
    round: 2,
    session: "s1",
  },
  {
    name: "a new run can replace the session",
    events: [start({ session: "s1" }), ev("run_finished", { status: "success" }), start({ session: "s2" })],
    status: "working",
    round: 2,
    session: "s2",
  },
  {
    name: "a repeated run_started mid-run stays in the same round",
    events: [start(), start()],
    status: "working",
    round: 1,
  },
  { name: "notes change nothing", events: [start(), ev("note", { text: "hi" })], status: "working", round: 1 },
  {
    name: "moves and usage change no status",
    events: [ev("moved", { from: "backlog", to: "todo" }), start(), ev("usage", { cost_usd: 1 })],
    status: "working",
    round: 1,
  },
  {
    name: "a resume keeps the round and records its session",
    events: [start({ session: "s1" }), ev("flagged", { note: "?" }), ev("unflagged", { by: "human" }), ev("run_resumed", { session: "s1" })],
    status: "working",
    round: 1,
    session: "s1",
  },
];

for (const { name, events, status, round, session } of transitions) {
  test(`fold: ${name}`, () => {
    const state = fold(events);
    assert.equal(state.status, status);
    assert.equal(state.round, round);
    assert.equal(state.session, session);
    assert.equal(state.events, events);
  });
}

test("fold: reviews are tracked per round and earlier rounds are kept", () => {
  const state = fold([
    start(),
    ev("review_set", { reviews: ["security", "api"] }),
    ev("review_result", { review: "api", status: "failed", note: "missing 401 test" }),
    ev("round_started"),
    ev("review_set", { reviews: ["api"] }),
    ev("review_result", { review: "api", status: "success" }),
  ]);
  assert.deepEqual(
    state.reviewsByRound,
    new Map([
      [
        1,
        [
          { name: "security", status: "pending" },
          { name: "api", status: "failed", note: "missing 401 test" },
        ],
      ],
      [2, [{ name: "api", status: "success" }]],
    ]),
  );
});

test("fold: the checks result lands in the round it ran in", () => {
  const state = fold([
    start(),
    ev("checks", { status: "failed", note: "npm test: 2 failures" }),
    ev("round_started"),
    ev("checks", { status: "success" }),
  ]);
  assert.deepEqual(
    state.checksByRound,
    new Map([
      [1, { status: "failed", note: "npm test: 2 failures" }],
      [2, { status: "success" }],
    ]),
  );
  assert.deepEqual(fold([start()]).checksByRound, new Map());
  assert.throws(() => ev("checks", { status: "pending" }), { code: "invalid_event" });
});

test("fold: the risk is the latest rating, and an unrated ticket has none", () => {
  assert.equal(fold([start()]).risk, undefined);
  assert.deepEqual(fold([start(), ev("rated", { risk: "low", note: "one file" })]).risk, { level: "low", note: "one file" });
  assert.deepEqual(fold([start(), ev("rated", { risk: "low" }), ev("rated", { risk: "extreme", note: "drops a table" })]).risk, {
    level: "extreme",
    note: "drops a table",
  });
  assert.throws(() => ev("rated", { risk: "spicy" }), { code: "invalid_event" });
  assert.throws(() => ev("rated"), { code: "invalid_event" });
});

test("fold: a pull request is open until it merges", () => {
  const opened = [start(), ev("run_finished", { status: "success" }), ev("pr_opened", { url: "https://github.com/o/r/pull/7", number: 7 })];

  assert.equal(fold([start()]).pr, undefined);
  assert.deepEqual(fold(opened).pr, { url: "https://github.com/o/r/pull/7", number: 7, merged: false });
  assert.deepEqual(fold([...opened, ev("merged")]).pr, { url: "https://github.com/o/r/pull/7", number: 7, merged: true });
  assert.equal(fold([start(), ev("merged")]).pr, undefined);
  assert.equal(fold([...opened, ev("merged")]).status, "success");
  assert.throws(() => ev("pr_opened", { url: "https://github.com/o/r/pull/7" }), { code: "invalid_event" });
  assert.throws(() => ev("pr_opened", { url: "https://github.com/o/r/pull/7", number: 0 }), { code: "invalid_event" });
});

test("fold: usage sums cost per ticket, per round and per model, and keeps the last model", () => {
  const state = fold([
    start({ model: "opus" }),
    ev("usage", { cost_usd: 1.25, model: "claude-opus-5-5", models: { "claude-opus-5-5": 1, "claude-haiku-4-5": 0.25 } }),
    ev("run_resumed", { session: "s1" }),
    ev("usage", { cost_usd: 0.5, model: "claude-opus-5-5" }),
    ev("run_finished", { status: "failed" }),
    start({ model: "sonnet" }),
    ev("usage", { cost_usd: 2 }),
  ]);

  assert.equal(state.cost.total, 3.75);
  assert.deepEqual(state.cost.byRound, new Map([[1, 1.75], [2, 2]]));
  assert.deepEqual(
    state.cost.byModel,
    new Map([["claude-opus-5-5", 1.5], ["claude-haiku-4-5", 0.25], ["unknown", 2]]),
  );
  assert.equal(state.model, "sonnet");
  assert.equal(fold([start({ model: "opus" }), ev("usage", { cost_usd: 0, model: "claude-opus-5-5" })]).model, "claude-opus-5-5");
  assert.deepEqual(fold([]).cost, { total: 0, byRound: new Map(), byModel: new Map() });
});
