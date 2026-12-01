import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../core/config.ts";
import { fold, parseEvent } from "../core/jobs.ts";
import { parseTicketId } from "../core/ticket.ts";
import type { JobEvent, PhaseName, TicketId, TicketMode } from "../core/types.ts";
import { wantsRun, type Want } from "./trigger.ts";

const T = "2026-12-01T10:00:00.000Z";

const columns = [
  { name: "backlog", description: "" },
  { name: "todo", description: "" },
  { name: "plan", description: "", skill: "/plan" },
  { name: "done", description: "" },
];
const single = parseConfig({ prefix: "MDT", intake: "todo", flow: { mode: "single", command: "/poteto-mode" }, columns });
const perPhase = parseConfig({ prefix: "MDT", intake: "todo", flow: { mode: "per_phase" }, columns });

function ev(type: string, fields: Record<string, unknown> = {}): JobEvent {
  return parseEvent({ type, ...fields }, T);
}

const move = (from: string, to: string) => ev("moved", { from, to });
const started = ev("run_started", { flow: "/poteto-mode", session: "s1" });

interface Case {
  readonly name: string;
  readonly phase: string;
  readonly events: readonly JobEvent[];
  readonly mode?: TicketMode;
  readonly blockedBy?: readonly TicketId[];
  readonly config?: typeof single;
  readonly want: Want | undefined;
}

const startTodo: Want = { kind: "start", phase: "todo" as PhaseName, command: "/poteto-mode" };

const cases: readonly Case[] = [
  { name: "a ticket created in the intake column starts", phase: "todo", events: [], want: startTodo },
  { name: "moving into the intake column starts", phase: "todo", events: [move("backlog", "todo")], want: startTodo },
  {
    name: "a run already finished for this entry does not start again",
    phase: "todo",
    events: [move("backlog", "todo"), started, ev("run_finished", { status: "success" })],
    want: undefined,
  },
  {
    name: "a failed run stays failed in its column",
    phase: "todo",
    events: [move("backlog", "todo"), started, ev("run_finished", { status: "failed" })],
    want: undefined,
  },
  {
    name: "moving out and back in after a failure starts again",
    phase: "todo",
    events: [move("backlog", "todo"), started, ev("run_finished", { status: "failed" }), move("todo", "backlog"), move("backlog", "todo")],
    want: startTodo,
  },
  { name: "a column other than intake does not start", phase: "backlog", events: [], want: undefined },
  {
    name: "a phase edited by hand is not an entry",
    phase: "todo",
    events: [move("backlog", "plan")],
    want: undefined,
  },
  { name: "manual tickets never start", phase: "todo", events: [move("backlog", "todo")], mode: "manual", want: undefined },
  {
    name: "blocked tickets never start",
    phase: "todo",
    events: [move("backlog", "todo")],
    blockedBy: [parseTicketId("MDT-9")],
    want: undefined,
  },
  {
    name: "a ticket waiting on a human does not start",
    phase: "todo",
    events: [move("backlog", "todo"), started, ev("flagged", { note: "?" }), move("todo", "backlog"), move("backlog", "todo")],
    want: undefined,
  },
  {
    name: "a working run with no process, as after a restart, resumes its session",
    phase: "todo",
    events: [move("backlog", "todo"), started],
    want: { kind: "resume", session: "s1" },
  },
  {
    name: "an unflagged run resumes its session",
    phase: "todo",
    events: [started, ev("flagged", { note: "?" }), ev("unflagged", { by: "human" })],
    want: { kind: "resume", session: "s1" },
  },
  {
    name: "a working run without a session cannot resume",
    phase: "todo",
    events: [ev("run_started", { flow: "/poteto-mode" }), ev("flagged", { note: "?" }), ev("unflagged", { by: "human" })],
    want: undefined,
  },
  {
    name: "a manual ticket's session is never resumed",
    phase: "todo",
    events: [started, ev("flagged", { note: "?" }), ev("unflagged", { by: "human" })],
    mode: "manual",
    want: undefined,
  },
  {
    name: "per phase, a column with a skill starts it",
    phase: "plan",
    events: [move("todo", "plan")],
    config: perPhase,
    want: { kind: "start", phase: "plan" as PhaseName, command: "/plan" },
  },
  { name: "per phase, a column without a skill does not start", phase: "todo", events: [move("backlog", "todo")], config: perPhase, want: undefined },
];

for (const { name, phase, events, mode = "agent", blockedBy = [], config = single, want } of cases) {
  test(`wantsRun: ${name}`, () => {
    const meta = {
      id: parseTicketId("MDT-1"),
      title: "x",
      kind: "task",
      phase: phase as PhaseName,
      mode,
      labels: [],
      depends_on: [],
      created: T,
      updated: T,
    } as const;
    assert.deepEqual(wantsRun(config, { meta, job: fold(events), blockedBy }), want);
  });
}
