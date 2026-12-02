import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CONFIG, TEMPLATE, tempProject } from "../test/project.ts";
import { CHECKS_SCRIPT, checksPath } from "./init.ts";
import { createTicket, parseTicketId } from "./ticket.ts";
import { validateProject } from "./validate.ts";

test("a project whose config, template and tickets all load has no problems", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "First" });
  await createTicket(root, { title: "Second", depends_on: [parseTicketId("MDT-1")] });

  await writeFile(checksPath(root), CHECKS_SCRIPT);

  assert.deepEqual(await validateProject(root), { problems: [], notes: [] });
});

test("a project with no checks script is valid, with a note that nothing gates its pull requests", async () => {
  const { root } = await tempProject();

  const { problems, notes } = await validateProject(root);

  assert.deepEqual(problems, []);
  assert.equal(notes.length, 1, notes.join("\n"));
  assert.match(notes[0] ?? "", /^no checks\.sh: finished tickets become pull requests without running any checks/);
});

test("validate reports a broken template, unreadable tickets, unknown phases and missing references", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "Lost" });
  await createTicket(root, { title: "Waiting", depends_on: [parseTicketId("MDT-9")] });
  const lost = join(root, "tickets", "MDT-1.md");
  await writeFile(lost, (await readFile(lost, "utf8")).replace("phase: backlog", "phase: doing"));
  await writeFile(join(root, "tickets", "MDT-3.md"), "---\nid: MDT-3\n---\nno title\n");
  await writeFile(join(root, "TEMPLATE.md"), TEMPLATE.replace("kind: task", "kind: epic"));

  const { problems } = await validateProject(root);

  assert.equal(problems.length, 4, problems.join("\n"));
  assert.match(problems[0] ?? "", /TEMPLATE\.md: kind must be/);
  assert.match(problems[1] ?? "", /MDT-3\.md: title is required/);
  assert.match(problems[2] ?? "", /MDT-1\.md: "doing" is not a column \(columns: backlog, todo, review, need-human, done\)/);
  assert.match(problems[3] ?? "", /MDT-2\.md: refers to tickets that do not exist: MDT-9/);
});

test("validate reports an invalid config and still checks every ticket", async () => {
  const { root } = await tempProject();
  await createTicket(root, { title: "First" });
  await writeFile(join(root, "config.yaml"), CONFIG.replace("intake: todo", "intake: doing"));
  await writeFile(join(root, "tickets", "MDT-2.md"), "not a ticket\n");

  const { problems } = await validateProject(root);

  assert.equal(problems.length, 2, problems.join("\n"));
  assert.match(problems[0] ?? "", /invalid config: intake "doing" is not one of the columns/);
  assert.match(problems[1] ?? "", /MDT-2\.md: must start with a --- frontmatter block ---/);
});
