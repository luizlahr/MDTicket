import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { tempProject } from "../test/project.ts";
import { advance, loadBoard, moveTicket, recordEvent } from "./board.ts";
import { appendEvent, readEvents } from "./jobs.ts";
import { createTicket, parseTicketId, readTicket, updateTicket } from "./ticket.ts";

const MDT1 = parseTicketId("MDT-1");
const MDT2 = parseTicketId("MDT-2");
const MDT3 = parseTicketId("MDT-3");
const MDT9 = parseTicketId("MDT-9");

test("loadBoard joins job state and lists unfinished dependencies as blockers", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "Done dep" });
  await createTicket(root, { title: "Open dep" });
  await createTicket(root, { title: "Blocked" });
  await moveTicket(root, MDT1, "done");
  await updateTicket(root, MDT3, { meta: { depends_on: [MDT1, MDT2, MDT9] } });
  await appendEvent(root, MDT2, { type: "run_started", flow: "/poteto-mode", session: "s1" });

  const board = await loadBoard(root);

  assert.equal(board.config.prefix, "MDT");
  assert.deepEqual(board.invalid, []);
  const byId = new Map(board.tickets.map((t) => [t.meta.id, t]));
  assert.deepEqual(byId.get(MDT3)?.blockedBy, [MDT2, MDT9]);
  assert.deepEqual(byId.get(MDT1)?.blockedBy, []);
  assert.equal(byId.get(MDT2)?.job.status, "working");
  assert.equal(byId.get(MDT2)?.job.session, "s1");
  assert.equal(byId.get(MDT1)?.job.status, "idle");
});

test("one broken ticket file is reported without hiding the rest of the board", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "Fine" });
  await writeFile(join(root, "tickets", "MDT-2.md"), "---\nid: MDT-2\n---\n");

  const board = await loadBoard(root);

  assert.deepEqual(board.tickets.map((t) => t.meta.id), [MDT1]);
  assert.deepEqual(board.invalid.map((t) => t.id), [MDT2]);
});

test("moveTicket rejects an unknown column", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "x" });
  await assert.rejects(moveTicket(root, MDT1, "doing"), { name: "MdtError", code: "unknown_phase" });
});

test("moveTicket refuses a ticket an agent is working, and allows it once the run finishes", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "x" });
  await appendEvent(root, MDT1, { type: "run_started", flow: "/poteto-mode" });

  await assert.rejects(moveTicket(root, MDT1, "review"), { code: "ticket_working" });
  assert.equal((await readTicket(root, MDT1)).meta.phase, "backlog");

  await appendEvent(root, MDT1, { type: "flagged", note: "which queue?" });
  assert.equal((await moveTicket(root, MDT1, "todo")).meta.phase, "todo");
});

test("moving to the current column changes nothing", async () => {
  const { root } = await tempProject();
  const created = await createTicket(root, { title: "x" });
  assert.deepEqual(await moveTicket(root, MDT1, "backlog"), created);
  assert.deepEqual(await readEvents(root, MDT1), []);
});

test("every move records where the ticket came from and went to", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "x" });

  await moveTicket(root, MDT1, "todo", "human");
  await moveTicket(root, MDT1, "review");

  const moves = (await readEvents(root, MDT1)).map(({ t: _t, ...rest }) => rest);
  assert.deepEqual(moves, [
    { type: "moved", from: "backlog", to: "todo", by: "human" },
    { type: "moved", from: "todo", to: "review" },
  ]);
});

test("advance moves to the next column and stops at the last", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "x" });
  assert.equal((await advance(root, MDT1)).meta.phase, "todo");

  await moveTicket(root, MDT1, "done");
  const atEnd = await readTicket(root, MDT1);
  assert.deepEqual(await advance(root, MDT1), atEnd);
});

test("recordEvent advances a ticket whose run finished with success, and only then", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "x" });
  await recordEvent(root, MDT1, { type: "run_started", flow: "/poteto-mode" });

  const failed = await recordEvent(root, MDT1, { type: "run_finished", status: "failed" });
  assert.equal(failed.job.status, "failed");
  assert.equal(failed.moved, undefined);
  assert.equal((await readTicket(root, MDT1)).meta.phase, "backlog");

  await recordEvent(root, MDT1, { type: "round_started" });
  const succeeded = await recordEvent(root, MDT1, { type: "run_finished", status: "success" });
  assert.equal(succeeded.job.status, "success");
  assert.equal(succeeded.job.round, 2);
  assert.equal(succeeded.moved?.meta.phase, "todo");
  assert.equal((await readTicket(root, MDT1)).meta.phase, "todo");
  const last = succeeded.job.events.at(-1);
  assert.deepEqual(last, { type: "moved", from: "backlog", to: "todo", by: "auto-advance", t: last?.t });
});

test("a run that succeeds in the last agent column waits for delivery instead of advancing", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "x" });
  await moveTicket(root, MDT1, "todo");
  await recordEvent(root, MDT1, { type: "run_started", flow: "/poteto-mode" });

  const succeeded = await recordEvent(root, MDT1, { type: "run_finished", status: "success" });

  assert.equal(succeeded.job.status, "success");
  assert.equal(succeeded.moved, undefined);
  assert.equal((await readTicket(root, MDT1)).meta.phase, "todo");
  assert.deepEqual(succeeded.job.events.map((e) => e.type), ["moved", "run_started", "run_finished"]);
});

test("recordEvent refuses a ticket that does not exist and writes no job log", async () => {
  const { root } = await tempProject();
  await assert.rejects(recordEvent(root, MDT9, { type: "note", text: "hello" }), { code: "ticket_not_found" });
  assert.deepEqual(await readEvents(root, MDT9), []);
});
