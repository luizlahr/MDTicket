import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, realpath } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key !== "MDTICKET_ROOT" && key !== "NODE_TEST_CONTEXT"),
);

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function cli(cwd: string, ...args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    execFile(process.execPath, [MAIN, ...args], { cwd, env }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
      resolve({ code, stdout, stderr });
    });
  });
}

async function ok(cwd: string, ...args: string[]): Promise<string> {
  const run = await cli(cwd, ...args);
  assert.equal(run.code, 0, `mdticket ${args.join(" ")} failed: ${run.stderr}`);
  return run.stdout.trim();
}

async function userError(cwd: string, ...args: string[]): Promise<string> {
  const run = await cli(cwd, ...args);
  assert.equal(run.code, 1, `mdticket ${args.join(" ")} should fail`);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /^mdticket: [^\n]+\n$/);
  return run.stderr;
}

async function show(cwd: string, id: string): Promise<{ meta: { phase: string }; job: { status: string; round: number } }> {
  return JSON.parse(await ok(cwd, "show", id, "--json"));
}

test("a ticket goes through the whole lifecycle from the CLI", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "mdt-cli-")));

  await ok(cwd, "init", "--prefix", "MDT", "--columns", "backlog,todo,review,done", "--intake", "todo", "--flow", "/poteto-mode");
  assert.equal(await ok(cwd, "new", "Fix", "login", "--kind", "bug", "--label", "auth"), "MDT-1");
  await ok(cwd, "move", "MDT-1", "todo");
  await ok(cwd, "event", "MDT-1", "run_started", '{"flow":"/poteto-mode","session":"s1"}');
  const started = await show(cwd, "MDT-1");
  assert.equal(started.meta.phase, "todo");
  assert.equal(started.job.status, "working");
  assert.equal(started.job.round, 1);

  assert.match(await userError(cwd, "move", "MDT-1", "review"), /being worked/);

  await ok(cwd, "flag", "MDT-1", "Two queue libs fit; see options");
  assert.equal((await show(cwd, "MDT-1")).job.status, "waiting");
  await ok(cwd, "unflag", "MDT-1");
  assert.equal((await show(cwd, "MDT-1")).job.status, "working");
  await ok(cwd, "note", "MDT-1", "tests added");

  await ok(cwd, "finish", "MDT-1", "success");
  const finished = await show(cwd, "MDT-1");
  assert.equal(finished.meta.phase, "review");
  assert.equal(finished.job.status, "success");
  assert.equal(finished.job.round, 1);

  const board = JSON.parse(await ok(cwd, "list", "--json"));
  assert.deepEqual(
    board.tickets.map((t: { meta: { id: string } }) => t.meta.id),
    ["MDT-1"],
  );
  assert.match(await ok(cwd, "list"), /^MDT-1\s+review\s+success\s+r1\s+Fix login$/);
});

test("user errors exit 1 with one line on stderr", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "mdt-cli-")));
  assert.match(await userError(cwd, "list"), /run mdticket init/);

  await ok(cwd, "init", "--prefix", "MDT");
  await ok(cwd, "new", "A ticket");
  assert.match(await userError(cwd, "move", "MDT-1", "nowhere"), /not a column/);
  assert.match(await userError(cwd, "event", "MDT-1", "exploded"), /type must be/);
  assert.match(await userError(cwd, "event", "MDT-1", "run_started", "{}"), /flow/);
  assert.match(await userError(cwd, "event", "MDT-1", "note", "not json"), /JSON object/);
  assert.match(await userError(cwd, "show", "MDT-9"), /does not exist/);
  assert.match(await userError(cwd, "show", "nope"), /not a ticket id/);
  assert.match(await userError(cwd, "new", "x", "--kind", "epic"), /--kind/);
  assert.match(await userError(cwd, "new", "x", "--bogus"), /Unknown option/);
  assert.match(await userError(cwd, "finish", "MDT-1", "maybe"), /usage/);
  assert.match(await userError(cwd, "launch"), /unknown command/);
});

test("serve prints the board URL and serves the project's tickets", async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "mdt-cli-")));
  await ok(cwd, "init", "--prefix", "MDT");
  await ok(cwd, "new", "Served");

  const child = spawn(process.execPath, [MAIN, "serve", "--port", "0"], { cwd, env });
  t.after(() => child.kill());
  const [chunk] = await once(child.stdout, "data");
  const url = String(chunk).trim();

  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const board = await (await fetch(`${url}/api/board`)).json();
  assert.deepEqual(
    board.tickets.map((t: { meta: { title: string } }) => t.meta.title),
    ["Served"],
  );
  assert.match(await userError(cwd, "serve", "--port", "http"), /--port/);
});
