import assert from "node:assert/strict";
import { readFile, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { TEMPLATE_BODY, tempProject } from "../test/project.ts";
import {
  createTicket,
  listTicketIds,
  nextId,
  parseTicket,
  parseTicketId,
  readTicket,
  ticketPath,
  updateSections,
  updateTicket,
} from "./ticket.ts";

const MDT1 = parseTicketId("MDT-1");

const handWritten = [
  "---",
  "id: MDT-1",
  "title: Fix login",
  "kind: bug # what went wrong",
  "phase: todo",
  "estimate: 3",
  "created: 2020-01-01T00:00:00.000Z",
  "updated: 2020-01-01T00:00:00.000Z",
  "---",
  "",
].join("\n");
const oddBody = "\r\n## Description  \r\n\n---\nnot frontmatter: true\n\ttabbed\n\nno trailing newline";

test("createTicket fills the template with defaults, the first column and timestamps", async () => {
  const { root } = await tempProject();
  const created = await createTicket(root, { title: "Fix login" });

  assert.equal(created.meta.id, "MDT-1");
  assert.equal(created.meta.title, "Fix login");
  assert.equal(created.meta.kind, "task");
  assert.equal(created.meta.mode, "agent");
  assert.equal(created.meta.phase, "backlog");
  assert.deepEqual(created.meta.labels, []);
  assert.equal(created.meta.created, created.meta.updated);
  assert.ok(Math.abs(Date.parse(created.meta.created) - Date.now()) < 10_000);
  assert.equal(created.body, TEMPLATE_BODY);
  assert.deepEqual(await readTicket(root, MDT1), created);
  assert.match(await readFile(ticketPath(root, MDT1), "utf8"), /kind: task # task \| bug \| spike \| sprint/);
});

test("createTicket applies the given kind and labels", async () => {
  const { root } = await tempProject();
  const created = await createTicket(root, { title: "Crash", kind: "bug", labels: ["ui", "p1"] });
  assert.equal(created.meta.kind, "bug");
  assert.deepEqual((await readTicket(root, created.meta.id)).meta.labels, ["ui", "p1"]);
});

test("ids continue after the highest existing number for the prefix", async () => {
  const { root } = await tempProject();
  assert.equal(await nextId(root), "MDT-1");
  await writeFile(join(root, "tickets", "MDT-7.md"), "");
  await writeFile(join(root, "tickets", "OTHER-90.md"), "");
  assert.equal(await nextId(root), "MDT-8");
  assert.equal((await createTicket(root, { title: "Next" })).meta.id, "MDT-8");
});

test("concurrent creates never share an id", async () => {
  const { root } = await tempProject();
  const tickets = await Promise.all(Array.from({ length: 8 }, (_, i) => createTicket(root, { title: `T${i}` })));
  const ids = new Set(tickets.map((t) => t.meta.id));
  assert.equal(ids.size, 8);
  assert.deepEqual(await listTicketIds(root), [...ids].sort((a, b) => Number(a.slice(4)) - Number(b.slice(4))));
  assert.deepEqual((await readdir(join(root, "tickets"))).filter((n) => n.startsWith(".")), []);
});

test("updateTicket merges meta, bumps updated, and keeps body bytes, comments and unknown keys", async () => {
  const { root } = await tempProject();
  const path = ticketPath(root, MDT1);
  await writeFile(path, handWritten + oddBody);

  const updated = await updateTicket(root, MDT1, { meta: { priority: "high", labels: ["auth"] } });

  assert.equal(updated.meta.priority, "high");
  assert.deepEqual(updated.meta.labels, ["auth"]);
  assert.equal(updated.meta.kind, "bug");
  assert.ok(Date.parse(updated.meta.updated) > Date.parse("2020-01-01T00:00:00.000Z"));
  assert.equal(updated.meta.created, "2020-01-01T00:00:00.000Z");
  const text = await readFile(path, "utf8");
  assert.ok(text.endsWith(`---\n${oddBody}`));
  assert.match(text, /kind: bug # what went wrong/);
  assert.match(text, /estimate: 3/);
  assert.deepEqual(await readTicket(root, MDT1), updated);
});

test("updateTicket replaces the body and keeps the frontmatter bytes", async () => {
  const { root } = await tempProject();
  const path = ticketPath(root, MDT1);
  await writeFile(path, handWritten + oddBody);

  const updated = await updateTicket(root, MDT1, { body: "\n## Description\n\nRewritten\n" });

  assert.equal(updated.body, "\n## Description\n\nRewritten\n");
  assert.equal(updated.meta.title, "Fix login");
  const text = await readFile(path, "utf8");
  assert.ok(text.endsWith("---\n\n## Description\n\nRewritten\n"));
  assert.match(text, /kind: bug # what went wrong/);
  assert.deepEqual(await readTicket(root, MDT1), updated);
});

test("null in a patch clears an optional field", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "x", priority: "high" });
  const cleared = await updateTicket(root, MDT1, { meta: { priority: null } });
  assert.equal(cleared.meta.priority, undefined);
  assert.equal((await readTicket(root, MDT1)).meta.priority, undefined);
});

test("an update that would make the ticket invalid is rejected and nothing is written", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "x" });
  const before = await readFile(ticketPath(root, MDT1), "utf8");
  await assert.rejects(updateTicket(root, MDT1, { meta: { title: "" } }), { code: "invalid_ticket" });
  assert.equal(await readFile(ticketPath(root, MDT1), "utf8"), before);
});

test("a stale expectedMtimeMs refuses the save", async () => {
  const { root } = await tempProject();
  const loaded = await createTicket(root, { title: "x" });
  const path = ticketPath(root, MDT1);
  await writeFile(path, (await readFile(path, "utf8")).replace("title: x", "title: edited elsewhere"));
  await utimes(path, new Date(), new Date(loaded.mtimeMs + 5_000));

  await assert.rejects(updateTicket(root, MDT1, { meta: { priority: "high" } }, { expectedMtimeMs: loaded.mtimeMs }), {
    code: "stale_write",
  });
  assert.equal((await readTicket(root, MDT1)).meta.title, "edited elsewhere");

  const fresh = await readTicket(root, MDT1);
  const saved = await updateTicket(root, MDT1, { meta: { priority: "high" } }, { expectedMtimeMs: fresh.mtimeMs });
  assert.equal(saved.meta.priority, "high");
  assert.equal(saved.meta.title, "edited elsewhere");
});

test("parse errors list every bad field", () => {
  const text = "---\nid: MDT-1\ntitle: x\nkind: epic\nphase: todo\ndepends_on: [nope]\ncreated: yesterday\n---\n";
  assert.throws(() => parseTicket(text), (error: unknown) => {
    assert.ok(error instanceof Error && "code" in error && error.code === "invalid_ticket");
    for (const field of ["kind", "depends_on", "created", "updated"]) assert.match(error.message, new RegExp(field));
    return true;
  });
  assert.throws(() => parseTicket("no frontmatter"), { code: "invalid_ticket" });
});

test("readTicket reports a missing ticket and an id that disagrees with its file name", async () => {
  const { root } = await tempProject();
  await assert.rejects(readTicket(root, MDT1), { code: "ticket_not_found" });
  await writeFile(ticketPath(root, MDT1), handWritten.replace("id: MDT-1", "id: MDT-2"));
  await assert.rejects(readTicket(root, MDT1), { code: "invalid_ticket" });
});

test("createTicket fills named template sections and refuses unknown ones without writing", async () => {
  const { root } = await tempProject();
  const created = await createTicket(root, { title: "Fix login" }, { description: "Users get logged out.\n" });
  assert.equal(created.body, "\n## Description\n\nUsers get logged out.\n\n## Notes\n");

  await assert.rejects(createTicket(root, { title: "Other" }, { Goal: "x" }), /no section "Goal" \(sections: Description, Notes\)/);
  assert.deepEqual(await listTicketIds(root), [MDT1]);
});

test("updateSections replaces one section and keeps every other body byte", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "Fix login" });
  const body = "intro\n## Description\n\nold\n\n## Notes\n\n- keep\t\n";
  await updateTicket(root, MDT1, { body });

  const updated = await updateSections(root, MDT1, { Description: "\n\nnew\n\n" });
  assert.equal(updated.body, "intro\n## Description\n\nnew\n\n## Notes\n\n- keep\t\n");
  assert.equal((await readTicket(root, MDT1)).body, updated.body);
  await assert.rejects(updateSections(root, MDT1, { Tests: "x" }), /no section "Tests" \(sections: Description, Notes\)/);
});
