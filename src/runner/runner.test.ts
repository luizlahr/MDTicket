import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { appendEvent, fold, readEvents } from "../core/jobs.ts";
import { createTicket, parseTicketId, readTicket, updateTicket } from "../core/ticket.ts";
import type { IssuesRoot, JobEvent, JobState } from "../core/types.ts";
import type { BoardDto } from "../server/dto.ts";
import { startServer, type RunningServer } from "../server/server.ts";
import { MCP_TOOLS } from "./claude.ts";
import { ensureWorktree, hasWorktree, worktreePath } from "./worktree.ts";
import type { FakeCall, FakeStep } from "../test/fake-claude.ts";
import { addOrigin, CONFIG, gitCommit, gitProject, tempProject } from "../test/project.ts";

const FAKE = fileURLToPath(new URL("../test/fake-claude.ts", import.meta.url));
const FAKE_GH = fileURLToPath(new URL("../test/fake-gh.ts", import.meta.url));
const MDT1 = parseTicketId("MDT-1");
const MDT2 = parseTicketId("MDT-2");
const MDT3 = parseTicketId("MDT-3");
const git = promisify(execFile);

interface Harness {
  readonly root: IssuesRoot;
  readonly dir: string;
  /** Commits a `.issues/checks.sh` on the project's branch, so every ticket worktree carries it. */
  checks(body: string): Promise<void>;
  post(path: string, json?: unknown): Promise<number>;
  steps(id: string, steps: readonly FakeStep[]): Promise<void>;
  release(name: string): Promise<void>;
  calls(): Promise<FakeCall[]>;
  job(id: string): Promise<JobState>;
  board(): Promise<BoardDto>;
  stream(): Promise<BoardDto>;
  phase(id: string): Promise<string>;
  delivered(id: string): Promise<string>;
  restart(): Promise<void>;
}

async function harness(t: TestContext, config = CONFIG): Promise<Harness> {
  const { dir, root } = await gitProject(config);
  await addOrigin(dir);
  const fake = await realpath(await mkdtemp(join(tmpdir(), "mdt-fake-")));
  const bin = join(fake, "claude");
  await writeFile(bin, `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' "$@"\n`, { mode: 0o755 });
  await writeFile(join(fake, "gh"), `#!/bin/sh\nexec '${process.execPath}' '${FAKE_GH}' "$@"\n`, { mode: 0o755 });
  process.env["MDTICKET_CLAUDE_BIN"] = bin;
  process.env["MDTICKET_GH_BIN"] = join(fake, "gh");
  process.env["FAKE_CLAUDE_DIR"] = fake;
  process.env["FAKE_GH_DIR"] = fake;
  let server: RunningServer = await startServer({ root, port: 0, runner: true });
  t.after(() => server.close());
  const phase = async (id: string): Promise<string> => (await readTicket(root, parseTicketId(id))).meta.phase;
  return {
    root,
    dir,
    phase,
    async checks(body) {
      await writeFile(join(dir, ".issues", "checks.sh"), body);
      await gitCommit(dir, [join(".issues", "checks.sh")], "add the checks script");
    },
    board: async () => (await (await fetch(`${server.url}/api/board`)).json()) as BoardDto,
    stream: () => firstFrame(server.url),
    delivered: (id) =>
      until(`${id} to be delivered`, async () => {
        const at = await phase(id);
        if (at !== "need-human" && at !== "done") return false;
        const last = ofType(fold(await readEvents(root, parseTicketId(id))), "moved").at(-1);
        return last?.to === at && at;
      }),
    async post(path, json = {}) {
      const response = await fetch(`${server.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(json),
      });
      await response.text();
      return response.status;
    },
    steps: (id, steps) => writeFile(join(fake, `${id}.json`), JSON.stringify(steps)),
    release: (name) => writeFile(join(fake, name), ""),
    async calls() {
      const text = await readFile(join(fake, "calls.jsonl"), "utf8").catch(() => "");
      return text.split("\n").flatMap((line) => (line === "" ? [] : [JSON.parse(line) as FakeCall]));
    },
    job: async (id) => fold(await readEvents(root, parseTicketId(id))),
    async restart() {
      await server.close();
      server = await startServer({ root, port: 0, runner: true });
    },
  };
}

/** The snapshot the board stream sends on connect. */
async function firstFrame(url: string): Promise<BoardDto> {
  const response = await fetch(`${url}/api/stream`, { signal: AbortSignal.timeout(10_000) });
  assert.ok(response.body);
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const end = buffer.indexOf("\n\n");
    if (end !== -1) return JSON.parse(buffer.slice(0, end).replace("data: ", "")) as BoardDto;
  }
  return assert.fail("the stream ended before its first snapshot");
}

async function until<T>(label: string, probe: () => Promise<T | false | undefined>): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await probe();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function allowedTools(args: readonly string[]): readonly string[] {
  return args.slice(args.indexOf("--allowedTools") + 1);
}

function ofType<K extends JobEvent["type"]>(job: JobState, type: K): Extract<JobEvent, { readonly type: K }>[] {
  return job.events.filter((event): event is Extract<JobEvent, { readonly type: K }> => event.type === type);
}

const settled = (h: Harness, id: string, usages = 1) => async () => {
  const job = await h.job(id);
  return ofType(job, "usage").length >= usages && job.status !== "working" && job.status !== "waiting" && job;
};

const SETTINGS_CONFIG = `prefix: MDT
intake: todo
model: opus
effort: high
max_budget_usd: 2
allowed_tools: ["Bash(npm test:*)"]
flow:
  mode: single
  command: /poteto-mode
columns:
  - name: backlog
    description: Not ready
  - name: todo
    description: Ready for an agent
    context: Write the failing test first.
  - name: review
    description: Waiting for review
  - name: done
    description: Shipped
`;

test("moving a ticket into intake starts one run in its own git worktree with the configured claude args", async (t) => {
  const h = await harness(t, SETTINGS_CONFIG);
  await createTicket(h.root, { title: "Rate limit" });
  await h.steps("MDT-1", [{ note: "started", waitFor: "go", finish: "success" }]);

  assert.equal(await h.post("/api/tickets/MDT-1/move", { phase: "todo" }), 204);
  await until("the agent's note", async () => ofType(await h.job("MDT-1"), "note").length > 0);
  await createTicket(h.root, { title: "Another snapshot" });
  await appendEvent(h.root, MDT1, { type: "note", text: "a human poke" });
  await sleep(400);
  assert.equal((await h.calls()).length, 1);
  assert.equal((await h.job("MDT-1")).status, "working");

  await h.release("go");
  const job = await until("the run to settle", settled(h, "MDT-1"));

  const worktree = join(h.root, ".worktrees", "MDT-1");
  const [started, ...restarted] = ofType(job, "run_started");
  assert.deepEqual(restarted, []);
  assert.deepEqual(started, { type: "run_started", t: started?.t, phase: "todo", flow: "/poteto-mode", session: started?.session, worktree, model: "opus" });
  const [call] = await h.calls();
  assert.ok(call);
  assert.equal(call.cwd, worktree);
  assert.equal(call.root, h.root);
  assert.equal(call.path.split(delimiter)[0], join(h.root, ".jobs", "bin"));
  assert.equal(flag(call.args, "--session-id"), started?.session);
  assert.equal(flag(call.args, "--output-format"), "stream-json");
  assert.ok(call.args.includes("--verbose"));
  assert.equal(flag(call.args, "--permission-mode"), "acceptEdits");
  assert.equal(flag(call.args, "--model"), "opus");
  assert.equal(flag(call.args, "--effort"), "high");
  assert.equal(flag(call.args, "--max-budget-usd"), "2");
  assert.deepEqual(allowedTools(call.args), ["Bash(npm test:*)", "Bash(mdticket:*)", "Bash(git add:*)", "Bash(git commit:*)", ...MCP_TOOLS]);
  const prompt = flag(call.args, "-p") ?? "";
  assert.match(prompt, /^\/poteto-mode MDT-1\n/);
  for (const line of [
    join(h.root, "tickets", "MDT-1.md"),
    "mdticket rate MDT-1 <low|medium|high|extreme>",
    "| extreme | Production data or infrastructure",
    `review_set '{"reviews":["code"]}'`,
    "Stop after 3 rounds",
    'mdticket flag MDT-1 "your question"',
    "mdticket finish MDT-1 success",
    "Write the failing test first.",
  ]) {
    assert.ok(prompt.includes(line), `prompt mentions ${line}`);
  }

  const { stdout: branch } = await git("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: worktree });
  assert.equal(branch.trim(), "mdticket/MDT-1");
  assert.match(await readFile(join(h.root, ".gitignore"), "utf8"), /^\.worktrees\/$/m);
  assert.equal(await h.delivered("MDT-1"), "need-human", "an unrated ticket waits for a human");
  assert.deepEqual((await h.job("MDT-1")).pr, { url: "https://github.com/acme/app/pull/7", number: 7, merged: false });
  assert.deepEqual(ofType(await h.job("MDT-1"), "note").map((n) => n.text).slice(0, 2), ["started", "a human poke"]);
  assert.deepEqual(ofType(job, "usage"), [
    {
      type: "usage",
      t: ofType(job, "usage")[0]?.t,
      cost_usd: 0.5,
      model: "claude-opus-5-5",
      input_tokens: 1500,
      output_tokens: 400,
      duration_ms: 1500,
      models: { "claude-opus-5-5": 0.5 },
    },
  ]);
  assert.equal(job.cost.total, 0.5);
  assert.match(await readFile(join(h.root, ".jobs", "MDT-1.log"), "utf8"), /"type":"result"/);
});

test("max_parallel holds further runs in a queue until a slot frees", async (t) => {
  const h = await harness(t, `${CONFIG}max_parallel: 1\n`);
  await createTicket(h.root, { title: "First" });
  await createTicket(h.root, { title: "Second" });
  await h.steps("MDT-1", [{ waitFor: "go-MDT-1", finish: "success" }]);
  await h.steps("MDT-2", [{ waitFor: "go-MDT-2", finish: "success" }]);

  await h.post("/api/tickets/MDT-1/move", { phase: "todo" });
  await h.post("/api/tickets/MDT-2/move", { phase: "todo" });
  await until("the first run", async () => (await h.calls()).length === 1);
  await sleep(400);
  assert.deepEqual((await h.calls()).map((c) => c.id), ["MDT-1"]);
  assert.equal((await h.job("MDT-2")).status, "idle");
  assert.deepEqual((await h.board()).queue, ["MDT-2"], "the waiting ticket is in the snapshot's queue");
  assert.deepEqual((await h.stream()).queue, ["MDT-2"], "and in the snapshot the board stream sends");

  await h.release("go-MDT-1");
  await until("the queued run", async () => (await h.calls()).length === 2);
  assert.deepEqual((await h.calls()).map((c) => c.id), ["MDT-1", "MDT-2"]);
  await h.release("go-MDT-2");
  await until("the second run to settle", settled(h, "MDT-2"));
  assert.deepEqual((await h.board()).queue, []);
});

test("a flag ends the turn, and unflagging resumes the same session with the human's notes", async (t) => {
  const h = await harness(t);
  await createTicket(h.root, { title: "Pick a queue" });
  await h.steps("MDT-1", [{ flag: "Which queue library?" }, { note: "going with pg-boss", finish: "success" }]);

  await h.post("/api/tickets/MDT-1/move", { phase: "todo" });
  const waiting = await until("the flagged run to exit", async () => {
    const job = await h.job("MDT-1");
    return job.status === "waiting" && ofType(job, "usage").length === 1 && job;
  });
  assert.deepEqual(ofType(waiting, "run_finished"), []);

  await appendEvent(h.root, MDT1, { type: "note", text: "Use pg-boss; we already run Postgres." });
  assert.equal(await h.post("/api/tickets/MDT-1/unflag"), 204);
  const job = await until("the resumed run to settle", settled(h, "MDT-1", 2));

  const session = ofType(job, "run_started")[0]?.session;
  const [first, second] = await h.calls();
  assert.equal(flag(first?.args ?? [], "--session-id"), session);
  assert.equal(flag(second?.args ?? [], "--resume"), session);
  assert.equal(flag(second?.args ?? [], "--session-id"), undefined);
  assert.match(flag(second?.args ?? [], "-p") ?? "", /^A human unflagged MDT-1 and left these notes:\n- Use pg-boss; we already run Postgres\./);
  assert.equal(ofType(job, "run_started").length, 1);
  assert.deepEqual(ofType(job, "run_resumed").map((e) => e.session), [session]);
  assert.deepEqual(ofType(job, "note").map((e) => e.text), ["Use pg-boss; we already run Postgres.", "going with pg-boss"]);
  assert.equal(job.status, "success");
  assert.equal(job.cost.total, 1);
  assert.deepEqual(job.cost.byRound, new Map([[1, 1]]));
});

test("a run the agent never reported on finishes from claude's result or exit", async (t) => {
  const h = await harness(t);
  for (const title of ["Quiet", "Errored", "Crashed"]) await createTicket(h.root, { title });
  await h.steps("MDT-1", [{}]);
  await h.steps("MDT-2", [{ result: "error" }]);
  await h.steps("MDT-3", [{ result: "none", stderr: "Credit balance is too low", exitCode: 1 }]);

  for (const id of ["MDT-1", "MDT-2", "MDT-3"]) await h.post(`/api/tickets/${id}/move`, { phase: "todo" });
  const finished = async (id: string) => {
    const job = await h.job(id);
    return ofType(job, "run_finished").length > 0 && job;
  };
  const quiet = await until("MDT-1 to finish", () => finished("MDT-1"));
  const errored = await until("MDT-2 to finish", () => finished("MDT-2"));
  const crashed = await until("MDT-3 to finish", () => finished("MDT-3"));

  assert.equal(quiet.status, "success");
  assert.equal(await h.delivered("MDT-1"), "need-human");
  assert.deepEqual(ofType(errored, "run_finished").map((e) => [e.status, e.note]), [["failed", "API Error: 529 overloaded"]]);
  assert.equal(await h.phase("MDT-2"), "todo");
  assert.equal(ofType(errored, "usage").length, 1);
  assert.deepEqual(ofType(crashed, "run_finished").map((e) => [e.status, e.note]), [["failed", "Credit balance is too low"]]);
  assert.deepEqual(ofType(crashed, "usage"), []);
});

test("stop kills the run's process group and fails the ticket without resuming it", async (t) => {
  const h = await harness(t);
  await createTicket(h.root, { title: "Runaway" });
  await createTicket(h.root, { title: "Idle" });
  await h.steps("MDT-1", [{ waitFor: "never" }]);

  await h.post("/api/tickets/MDT-1/move", { phase: "todo" });
  const [call] = await until("the run to start", async () => {
    const calls = await h.calls();
    return calls.length > 0 && calls;
  });
  assert.ok(call);
  assert.equal(await h.post("/api/tickets/MDT-1/stop"), 204);

  await until("the process to die", async () => {
    try {
      process.kill(call.pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  await sleep(400);
  const job = await h.job("MDT-1");
  assert.equal(job.status, "failed");
  assert.deepEqual(ofType(job, "run_finished").map((e) => e.note), ["stopped by human"]);
  assert.equal((await h.calls()).length, 1);
  assert.equal(await h.post("/api/tickets/MDT-2/stop"), 204);
  assert.deepEqual((await h.job("MDT-2")).events, []);
  assert.equal(await h.post("/api/tickets/MDT-9/stop"), 404);
});

const PER_PHASE_CONFIG = `prefix: MDT
intake: plan
model: opus
effort: low
flow:
  mode: per_phase
columns:
  - name: backlog
    description: ""
  - name: plan
    description: ""
    skill: /plan
    model: sonnet
  - name: build
    description: ""
    skill: /build
  - name: done
    description: ""
`;

test("per phase, each column runs its own skill with its own model, one after the other", async (t) => {
  const h = await harness(t, PER_PHASE_CONFIG);
  await createTicket(h.root, { title: "Two phases" });
  await h.steps("MDT-1", [
    { finish: "success", model: "claude-sonnet-4-5", cost: 0.25 },
    { finish: "success", cost: 1 },
  ]);

  await h.post("/api/tickets/MDT-1/move", { phase: "plan" });
  const job = await until("both phases to settle", settled(h, "MDT-1", 2));

  assert.equal(await h.delivered("MDT-1"), "need-human", "the last column with a skill delivers instead of advancing");
  const [plan, build] = await h.calls();
  assert.match(flag(plan?.args ?? [], "-p") ?? "", /^\/plan MDT-1\n/);
  assert.equal(flag(plan?.args ?? [], "--model"), "sonnet");
  assert.match(flag(build?.args ?? [], "-p") ?? "", /^\/build MDT-1\n/);
  assert.equal(flag(build?.args ?? [], "--model"), "opus");
  assert.equal(flag(build?.args ?? [], "--effort"), "low");
  assert.equal(plan?.cwd, build?.cwd);
  assert.deepEqual(ofType(job, "run_started").map((e) => [e.phase, e.flow, e.model]), [
    ["plan", "/plan", "sonnet"],
    ["build", "/build", "opus"],
  ]);
  assert.deepEqual(job.cost.byRound, new Map([[1, 0.25], [2, 1]]));
  assert.deepEqual(job.cost.byModel, new Map([["claude-sonnet-4-5", 0.25], ["claude-opus-5-5", 1]]));
  assert.equal(job.cost.total, 1.25);
});

test("manual and blocked tickets never run", async (t) => {
  const h = await harness(t);
  await createTicket(h.root, { title: "By hand", mode: "manual" });
  await createTicket(h.root, { title: "Blocked" });
  await createTicket(h.root, { title: "Control" });
  await updateTicket(h.root, MDT2, { meta: { depends_on: [parseTicketId("MDT-9")] } });
  await h.steps("MDT-3", [{ finish: "success" }]);

  for (const id of ["MDT-1", "MDT-2", "MDT-3"]) await h.post(`/api/tickets/${id}/move`, { phase: "todo" });
  await until("the control run to settle", settled(h, "MDT-3"));
  await sleep(200);

  assert.deepEqual((await h.calls()).map((c) => c.id), ["MDT-3"]);
  assert.deepEqual(ofType(await h.job("MDT-1"), "run_started"), []);
  assert.deepEqual(ofType(await h.job("MDT-2"), "run_started"), []);
  assert.equal(await h.delivered("MDT-3"), "need-human");
});

test("a failed run stays failed until a human moves the ticket back into the column", async (t) => {
  const h = await harness(t);
  await createTicket(h.root, { title: "Flaky" });
  await h.steps("MDT-1", [{ finish: "failed" }, { finish: "success" }]);

  await h.post("/api/tickets/MDT-1/move", { phase: "todo" });
  await until("the failed run to settle", settled(h, "MDT-1"));
  await createTicket(h.root, { title: "Another snapshot" });
  await sleep(400);
  assert.equal((await h.calls()).length, 1);
  assert.equal((await h.job("MDT-1")).status, "failed");

  await h.post("/api/tickets/MDT-1/move", { phase: "backlog" });
  await h.post("/api/tickets/MDT-1/move", { phase: "todo" });
  const job = await until("the second run to settle", settled(h, "MDT-1", 2));

  assert.equal(job.status, "success");
  const sessions = ofType(job, "run_started").map((e) => e.session);
  assert.equal(new Set(sessions).size, 2);
  assert.deepEqual((await h.calls()).map((c) => flag(c.args, "--session-id")), sessions);
});

test("shutting down leaves a working run untouched, and the next server resumes it", async (t) => {
  const h = await harness(t);
  await createTicket(h.root, { title: "Long" });
  await h.steps("MDT-1", [{ waitFor: "never" }, { finish: "success" }]);

  await h.post("/api/tickets/MDT-1/move", { phase: "todo" });
  await until("the run to start", async () => (await h.calls()).length === 1);
  await h.restart();
  const job = await until("the resumed run to settle", settled(h, "MDT-1"));

  const session = ofType(job, "run_started")[0]?.session;
  const [, resumed] = await h.calls();
  assert.equal(flag(resumed?.args ?? [], "--resume"), session);
  assert.match(flag(resumed?.args ?? [], "-p") ?? "", /restarted while you were working on MDT-1/);
  assert.equal(await h.delivered("MDT-1"), "need-human");
  assert.deepEqual(
    (await h.job("MDT-1")).events.map((e) => e.type),
    ["moved", "run_started", "run_resumed", "run_finished", "usage", "note", "pr_opened", "note", "moved"],
  );
  assert.equal(dirname(resumed?.cwd ?? ""), join(h.root, ".worktrees"));
});

test("a low-risk run is merged, lands in done and leaves no worktree", async (t) => {
  const h = await harness(t);
  await createTicket(h.root, { title: "Small fix" });
  await h.steps("MDT-1", [{ rate: "low", finish: "success" }]);

  await h.post("/api/tickets/MDT-1/move", { phase: "todo" });
  assert.equal(await h.delivered("MDT-1"), "done");

  const job = await h.job("MDT-1");
  assert.deepEqual(job.risk, { level: "low", note: "the fake agent rated it" });
  assert.equal(job.pr?.merged, true);
  assert.equal(await hasWorktree(h.root, MDT1), false);
});

test("a delivery the runner never finished runs when it starts again", async (t) => {
  const h = await harness(t);
  await createTicket(h.root, { title: "Half delivered" });
  await h.post("/api/tickets/MDT-1/move", { phase: "todo" });
  await appendEvent(h.root, MDT1, { type: "run_started", flow: "/poteto-mode", session: "s1" });
  await appendEvent(h.root, MDT1, { type: "rated", risk: "medium" });
  await appendEvent(h.root, MDT1, { type: "run_finished", status: "success" });

  await h.restart();

  assert.equal(await h.delivered("MDT-1"), "done");
  assert.equal((await h.job("MDT-1")).pr?.merged, true);
  assert.deepEqual((await h.calls()).map((c) => c.id), [], "delivery starts no agent");
});

test("entering done removes a clean worktree and keeps one with uncommitted work", async (t) => {
  const h = await harness(t);
  await createTicket(h.root, { title: "Clean" });
  await createTicket(h.root, { title: "Dirty" });
  for (const id of [MDT1, MDT2]) await ensureWorktree(h.root, id);
  await writeFile(join(worktreePath(h.root, MDT2), "scratch.txt"), "unsaved\n");

  await h.post("/api/tickets/MDT-1/move", { phase: "done" });
  await h.post("/api/tickets/MDT-2/move", { phase: "done" });

  await until("the clean worktree to go", async () => (await hasWorktree(h.root, MDT1)) === false);
  await sleep(200);
  assert.equal(await hasWorktree(h.root, MDT2), true);
});

test("a run that cannot start fails once with the reason instead of retrying", async (t) => {
  const h = await harness(t);
  await createTicket(h.root, { title: "No claude" });
  process.env["MDTICKET_CLAUDE_BIN"] = join(h.root, "missing-claude");
  await h.restart();
  await h.post("/api/tickets/MDT-1/move", { phase: "todo" });
  const missing = await until("the missing binary to fail the run", async () => {
    const job = await h.job("MDT-1");
    return job.status === "failed" && job;
  });

  const { root } = await tempProject();
  await createTicket(root, { title: "No repo" });
  const server = await startServer({ root, port: 0, runner: true });
  t.after(() => server.close());
  await fetch(`${server.url}/api/tickets/MDT-1/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phase: "todo" }),
  });
  const noRepo = await until("the missing repository to fail the run", async () => {
    const job = fold(await readEvents(root, MDT1));
    return job.status === "failed" && job;
  });
  await sleep(400);

  assert.match(ofType(missing, "run_finished")[0]?.note ?? "", /^could not start claude: spawn .*missing-claude ENOENT$/);
  assert.match(ofType(noRepo, "run_finished")[0]?.note ?? "", /^git worktree failed: /);
  assert.equal(ofType(await h.job("MDT-1"), "run_started").length, 1);
  assert.equal(ofType(fold(await readEvents(root, MDT1)), "run_started").length, 1);
});

test("checks that fail send the ticket back to the same session, and the next pass delivers it", async (t) => {
  const h = await harness(t);
  await createTicket(h.root, { title: "Rate limit" });
  const runs = join(h.dir, "checks-runs");
  await h.checks(
    `#!/bin/sh\nprintf x >> '${runs}'\n[ "$(wc -c < '${runs}' | tr -d ' ')" -gt 1 ] && exit 0\necho "2 of 128 tests fail in api/limit.test.ts" >&2\nexit 1\n`,
  );
  await h.steps("MDT-1", [{ rate: "low", finish: "success" }, { note: "fixed the 429 test", finish: "success" }]);

  await h.post("/api/tickets/MDT-1/move", { phase: "todo" });
  assert.equal(await h.delivered("MDT-1"), "done");

  const job = await h.job("MDT-1");
  assert.equal(job.round, 2);
  assert.deepEqual(job.checksByRound, new Map([
    [1, { status: "failed", note: ".issues/checks.sh failed (exit 1): 2 of 128 tests fail in api/limit.test.ts" }],
    [2, { status: "success" }],
  ]));
  assert.deepEqual(
    job.events.map((event) => event.type),
    ["moved", "run_started", "rated", "run_finished", "usage", "checks", "round_started", "run_resumed", "note", "run_finished", "usage", "checks", "pr_opened", "merged", "moved"],
  );
  const session = ofType(job, "run_started")[0]?.session;
  const [first, second] = await h.calls();
  assert.equal(flag(first?.args ?? [], "--session-id"), session);
  assert.equal(flag(second?.args ?? [], "--resume"), session, "the same agent fixes its own work");
  assert.ok((flag(first?.args ?? [], "-p") ?? "").includes("Run `sh .issues/checks.sh` from your worktree root"));
  const rework = flag(second?.args ?? [], "-p") ?? "";
  assert.match(rework, /^The checks gate failed for MDT-1, so no pull request was opened/);
  assert.ok(rework.includes("2 of 128 tests fail in api/limit.test.ts"), "the prompt carries the output");
  assert.ok(rework.includes(join(h.root, ".jobs", "MDT-1.checks.log")), "and the log path");
  assert.equal((await h.calls()).length, 2);
  assert.equal(await hasWorktree(h.root, MDT1), false);
});
