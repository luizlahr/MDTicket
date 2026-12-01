import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, parseConfig } from "./config.ts";
import { initProject } from "./init.ts";
import { createTicket } from "./ticket.ts";

const config = parseConfig({
  prefix: "APP",
  intake: "todo",
  flow: { mode: "per_phase" },
  columns: [
    { name: "backlog", description: "Ideas" },
    { name: "todo", description: "Ready", skill: "/poteto-mode" },
    { name: "done", description: "Shipped" },
  ],
});

async function tempDir(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "mdt-init-")));
}

test("initProject lays out a project that tickets can be created in", async () => {
  const dir = await tempDir();
  const { root, created } = await initProject(dir, config);

  assert.equal(root, join(dir, ".issues"));
  assert.deepEqual(created, [join(root, "config.yaml"), join(root, "TEMPLATE.md")]);
  assert.deepEqual(await loadConfig(root), config);
  assert.equal(await readFile(join(root, ".gitignore"), "utf8"), ".jobs/\n.worktrees/\n");

  const ticket = await createTicket(root, { title: "First" });
  assert.equal(ticket.meta.id, "APP-1");
  assert.equal(ticket.meta.phase, "backlog");
  assert.equal(ticket.meta.kind, "task");
  assert.equal(ticket.meta.mode, "agent");
  assert.match(ticket.body, /^\n## Description\n/);

  const template = await readFile(join(root, "TEMPLATE.md"), "utf8");
  for (const moved of ["current_agent", "ai_session", "flagged"]) assert.doesNotMatch(template, new RegExp(moved));
});

test("initProject never overwrites existing files", async () => {
  const dir = await tempDir();
  const { root } = await initProject(dir, config);
  await writeFile(join(root, "TEMPLATE.md"), "---\nkind: bug\n---\nmine\n");

  const again = await initProject(dir, { ...config, prefix: "OTHER" });

  assert.deepEqual(again.created, []);
  assert.equal((await loadConfig(root)).prefix, "APP");
  assert.equal(await readFile(join(root, "TEMPLATE.md"), "utf8"), "---\nkind: bug\n---\nmine\n");
  assert.equal(await readFile(join(root, ".gitignore"), "utf8"), ".jobs/\n.worktrees/\n");
});

test("initProject adds .jobs/ and .worktrees/ to an existing .issues/.gitignore", async () => {
  const dir = await tempDir();
  await mkdir(join(dir, ".issues"));
  await writeFile(join(dir, ".issues", ".gitignore"), "*.bak\n/.worktrees\n");

  const { root } = await initProject(dir, config);

  assert.equal(await readFile(join(root, ".gitignore"), "utf8"), "*.bak\n/.worktrees\n.jobs/\n");
});
