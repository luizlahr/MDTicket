import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadConfig, parseConfig, stringifyConfig } from "./config.ts";
import { CHECKS_SCRIPT, checksPath, initProject } from "./init.ts";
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

const run = promisify(execFile);

async function tempDir(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "mdt-init-")));
}

test("initProject lays out a project that tickets can be created in", async () => {
  const dir = await tempDir();
  const { root, created } = await initProject(dir, config);

  assert.equal(root, join(dir, ".issues"));
  assert.deepEqual(created, [join(root, "config.yaml"), join(root, "tickets"), join(root, "TEMPLATE.md"), checksPath(root)]);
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

test("initProject with no config validates the existing config.yaml and creates only what is missing", async () => {
  const dir = await tempDir();
  await mkdir(join(dir, ".issues"));
  const written = `# columns picked during setup\n${stringifyConfig(config)}`;
  await writeFile(join(dir, ".issues", "config.yaml"), written);

  const { root, created } = await initProject(dir);

  assert.deepEqual(created, [join(root, "tickets"), join(root, "TEMPLATE.md"), checksPath(root)]);
  assert.equal(await readFile(join(root, "config.yaml"), "utf8"), written);
  assert.equal(await readFile(join(root, ".gitignore"), "utf8"), ".jobs/\n.worktrees/\n");
  assert.equal((await createTicket(root, { title: "First" })).meta.id, "APP-1");
  assert.deepEqual((await initProject(dir)).created, []);
});

test("initProject refuses an invalid config.yaml with every problem and creates nothing", async () => {
  const dir = await tempDir();
  await mkdir(join(dir, ".issues"));
  await writeFile(join(dir, ".issues", "config.yaml"), "prefix: 9X\nintake: doing\nflow: {mode: single}\ncolumns:\n  - name: todo\n    description: Ready\n");

  await assert.rejects(initProject(dir), (error: Error) => {
    assert.match(error.message, /prefix must be/);
    assert.match(error.message, /intake "doing" is not one of the columns/);
    assert.match(error.message, /flow.command/);
    return true;
  });
  await assert.rejects(access(join(dir, ".issues", "TEMPLATE.md")), { code: "ENOENT" });
  await assert.rejects(access(join(dir, ".issues", "tickets")), { code: "ENOENT" });
});

test("initProject with no config and no config.yaml asks for a prefix", async () => {
  const dir = await tempDir();
  await assert.rejects(initProject(dir), /config\.yaml does not exist; run mdticket init --prefix/);
  await assert.rejects(access(join(dir, ".issues")), { code: "ENOENT" });
});

test("initProject writes a starter checks script that passes, and never rewrites the project's own", async () => {
  const dir = await tempDir();
  const { root } = await initProject(dir, config);

  const starter = await readFile(checksPath(root), "utf8");
  assert.equal(starter, CHECKS_SCRIPT);
  assert.match(starter, /^#!\/bin\/sh\n# The MDTicket runner runs this script/);
  assert.match(starter, /This file is yours to edit/);
  assert.match(starter, /MDTICKET_TICKET \(the ticket id\) and MDTICKET_BASE/);
  await run("sh", [checksPath(root)], { cwd: dir });

  await writeFile(checksPath(root), "#!/bin/sh\nnpm test\n");
  const again = await initProject(dir, config);

  assert.deepEqual(again.created, []);
  assert.equal(await readFile(checksPath(root), "utf8"), "#!/bin/sh\nnpm test\n");
});
