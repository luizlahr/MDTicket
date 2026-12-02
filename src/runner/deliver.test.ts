import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadBoard, moveTicket } from "../core/board.ts";
import { loadConfig } from "../core/config.ts";
import { appendEvent, fold, readEvents, type JobEventInput } from "../core/jobs.ts";
import { createTicket, parseTicketId, readTicket } from "../core/ticket.ts";
import type { BoardTicket, IssuesRoot, JobState, TicketId } from "../core/types.ts";
import type { FakeGh, FakeGhCall, FakeGhPr } from "../test/fake-gh.ts";
import { addOrigin, CONFIG, gitBranches, gitCommit, gitProject } from "../test/project.ts";
import { deliver } from "./deliver.ts";
import { ensureWorktree, git, hasWorktree, worktreePath } from "./worktree.ts";

const FAKE = fileURLToPath(new URL("../test/fake-gh.ts", import.meta.url));
const MDT1 = parseTicketId("MDT-1");

interface Harness {
  readonly root: IssuesRoot;
  readonly dir: string;
  readonly origin: string;
  ready(events: readonly JobEventInput[]): Promise<void>;
  plan(gh: FakeGh): Promise<void>;
  openPr(branch: string, pr: FakeGhPr): Promise<void>;
  /** Commits a `.issues/checks.sh` on the ticket's branch, the way a project ships one. */
  checks(body: string): Promise<void>;
  run(id?: TicketId): Promise<void>;
  gh(): Promise<FakeGhCall[]>;
  job(id?: TicketId): Promise<JobState>;
  phase(id?: TicketId): Promise<string>;
  checksLog(id?: TicketId): Promise<string>;
}

async function harness(config = CONFIG): Promise<Harness> {
  const { dir, root } = await gitProject(config);
  const origin = await addOrigin(dir);
  const fake = await realpath(await mkdtemp(join(tmpdir(), "mdt-gh-")));
  const ghBin = join(fake, "gh");
  await writeFile(ghBin, `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, FAKE_GH_DIR: fake };

  const board = async (id: TicketId): Promise<BoardTicket> => {
    const found = (await loadBoard(root)).tickets.find((ticket) => ticket.meta.id === id);
    assert.ok(found, `${id} is on the board`);
    return found;
  };
  return {
    root,
    dir,
    origin,
    /** A ticket in the intake column whose run committed its work in a worktree. */
    async ready(events) {
      const { meta } = await createTicket(root, { title: "Rate limit the API" });
      await moveTicket(root, meta.id, "todo");
      const worktree = await ensureWorktree(root, meta.id);
      await writeFile(join(worktree, "limit.ts"), "export const limit = 100;\n");
      await gitCommit(worktree, ["limit.ts"], `${meta.id}: add the limit`);
      await appendEvent(root, meta.id, { type: "run_started", flow: "/poteto-mode", session: "s1" });
      for (const event of events) await appendEvent(root, meta.id, event);
    },
    plan: (gh) => writeFile(join(fake, "gh.json"), JSON.stringify(gh)),
    openPr: (branch, pr) => writeFile(join(fake, "gh-prs.json"), JSON.stringify({ [branch]: pr })),
    async checks(body) {
      const worktree = worktreePath(root, MDT1);
      await mkdir(join(worktree, ".issues"), { recursive: true });
      await writeFile(join(worktree, ".issues", "checks.sh"), body);
      await gitCommit(worktree, [join(".issues", "checks.sh")], "add the checks script");
    },
    async run(id = MDT1) {
      await deliver({ root, config: await loadConfig(root), ghBin, env }, await board(id));
    },
    checksLog: (id = MDT1) => readFile(join(root, ".jobs", `${id}.checks.log`), "utf8").catch(() => ""),
    async gh() {
      const text = await readFile(join(fake, "gh-calls.jsonl"), "utf8").catch(() => "");
      return text.split("\n").flatMap((line) => (line === "" ? [] : [JSON.parse(line) as FakeGhCall]));
    },
    job: async (id = MDT1) => fold(await readEvents(root, id)),
    phase: async (id = MDT1) => (await readTicket(root, id)).meta.phase,
  };
}

function commands(calls: readonly FakeGhCall[]): string[] {
  return calls.map((call) => call.args.slice(0, 2).join(" "));
}

function createArgs(calls: readonly FakeGhCall[]): readonly string[] {
  return calls.find((call) => call.args[1] === "create")?.args ?? [];
}

test("a low-risk ticket is checked, pushed, merged and moved to done", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "low", note: "one new file" }, { type: "run_finished", status: "success" }]);
  await h.checks("#!/bin/sh\nexit 0\n");

  await h.run();

  const job = await h.job();
  assert.equal(await h.phase(), "done");
  assert.deepEqual(job.pr, { url: "https://github.com/acme/app/pull/7", number: 7, merged: true });
  assert.deepEqual(
    job.events.map((event) => event.type),
    ["moved", "run_started", "rated", "run_finished", "checks", "pr_opened", "merged", "moved"],
  );
  assert.deepEqual(job.checksByRound, new Map([[1, { status: "success" }]]));
  assert.deepEqual(commands(await h.gh()), ["repo view", "pr view", "pr create", "pr merge"]);
  assert.deepEqual(await gitBranches(h.origin), ["main", "mdticket/MDT-1"]);
  assert.equal(await hasWorktree(h.root, MDT1), false, "the worktree is gone before the branch is deleted");
  const create = createArgs(await h.gh());
  assert.equal(create[create.indexOf("--title") + 1], "MDT-1: Rate limit the API");
  assert.equal(create[create.indexOf("--base") + 1], "main", "the pull request targets the branch the checks merged");
  assert.match(create[create.indexOf("--body") + 1] ?? "", /Risk: low \(one new file\)/);
  assert.deepEqual((await h.gh()).at(-1)?.args, ["pr", "merge", "7", "--squash", "--delete-branch"]);
});

test("a high-risk ticket waits in need-human with its pull request open", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "high", note: "touches auth" }, { type: "run_finished", status: "success" }]);

  await h.run();

  const job = await h.job();
  assert.equal(await h.phase(), "need-human");
  assert.deepEqual(job.pr, { url: "https://github.com/acme/app/pull/7", number: 7, merged: false });
  assert.deepEqual(commands(await h.gh()), ["repo view", "pr view", "pr create"]);
  assert.match(job.events.findLast((event) => event.type === "note")?.text ?? "", /high \(touches auth\) risk.*pull\/7/);
  assert.equal(await hasWorktree(h.root, MDT1), true, "the worktree stays while a human decides");
});

test("a ticket that was never rated is treated as high risk", async () => {
  const h = await harness();
  await h.ready([{ type: "run_finished", status: "success" }]);

  await h.run();

  assert.equal(await h.phase(), "need-human");
  assert.equal((await h.job()).pr?.merged, false);
  assert.match((await h.job()).events.findLast((event) => event.type === "note")?.text ?? "", /without rating it/);
});

test("the reviews of the last round go in the pull request body", async () => {
  const h = await harness();
  await h.ready([
    { type: "rated", risk: "medium" },
    { type: "review_set", reviews: ["code", "security"] },
    { type: "review_result", review: "code", status: "failed", note: "no test for 429" },
    { type: "round_started" },
    { type: "review_set", reviews: ["code", "security"] },
    { type: "review_result", review: "code", status: "success" },
    { type: "review_result", review: "security", status: "success" },
    { type: "run_finished", status: "success" },
  ]);

  await h.run();

  const create = (await h.gh()).find((call) => call.args[1] === "create")?.args ?? [];
  const body = create[create.indexOf("--body") + 1] ?? "";
  assert.match(body, /Reviews, round 2:\n- code: success\n- security: success/);
  assert.doesNotMatch(body, /no test for 429/);
  assert.equal(await h.phase(), "done");
});

test("a gh that refuses hands the ticket to a human with the reason", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "low" }, { type: "run_finished", status: "success" }]);
  await h.plan({ fail: ["pr create"], reason: "gh: To get started with GitHub CLI, please run: gh auth login" });

  await h.run();

  const job = await h.job();
  assert.equal(await h.phase(), "need-human");
  assert.equal(job.pr, undefined);
  assert.match(job.events.findLast((event) => event.type === "note")?.text ?? "", /^delivery: gh pr create failed: .*gh auth login$/);
  assert.equal(await hasWorktree(h.root, MDT1), true);
});

test("a project with no origin hands the ticket to a human and never calls gh", async () => {
  const { dir, root } = await gitProject();
  const { meta } = await createTicket(root, { title: "Nowhere to push" });
  await appendEvent(root, meta.id, { type: "run_started", flow: "/poteto-mode" });
  await appendEvent(root, meta.id, { type: "run_finished", status: "success" });
  const worktree = await ensureWorktree(root, meta.id);
  await writeFile(join(worktree, "x.ts"), "export const x = 1;\n");
  await gitCommit(worktree, ["x.ts"], "work");
  const board = await loadBoard(root);
  const ticket = board.tickets[0];
  assert.ok(ticket);

  await deliver({ root, config: await loadConfig(root), ghBin: join(dir, "missing-gh") }, ticket);

  assert.equal((await readTicket(root, meta.id)).meta.phase, "need-human");
  assert.match(fold(await readEvents(root, meta.id)).events.findLast((e) => e.type === "note")?.text ?? "", /^delivery: git fetch failed: /);
});

test("delivery skips the steps its events already record, so a resumed delivery opens one pull request", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "low" }, { type: "run_finished", status: "success" }]);
  await h.openPr("mdticket/MDT-1", { url: "https://github.com/acme/app/pull/3", number: 3, merged: false });
  await appendEvent(h.root, MDT1, { type: "pr_opened", url: "https://github.com/acme/app/pull/3", number: 3 });

  await h.run();

  assert.equal(await h.phase(), "done");
  assert.deepEqual(commands(await h.gh()), ["repo view", "pr merge"]);
  assert.equal((await h.job()).pr?.merged, true);

  await h.run();

  assert.equal(await h.phase(), "done");
  assert.deepEqual(commands(await h.gh()), ["repo view", "pr merge", "repo view"]);
  assert.equal((await h.job()).events.filter((event) => event.type === "merged").length, 1);
});

test("uncommitted work left in the worktree is dropped with a note, not silently", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "low" }, { type: "run_finished", status: "success" }]);
  await writeFile(join(worktreePath(h.root, MDT1), "scratch.txt"), "half an idea\n");

  await h.run();

  assert.equal(await h.phase(), "done");
  assert.equal(await hasWorktree(h.root, MDT1), false);
  assert.match((await h.job()).events.findLast((event) => event.type === "note")?.text ?? "", /dropped uncommitted changes/);
});

const QUICK_CHECKS = `${CONFIG}checks_timeout_minutes: 0.03\n`;

/** A checks script that records the contract it ran under, then ends with the given exit code. */
function script(report: string, code: number): string {
  return `#!/bin/sh\nprintf '%s %s %s\\n' "$MDTICKET_TICKET" "$MDTICKET_BASE" "$(pwd)" > '${report}'\necho "checked the limit"\nexit ${code}\n`;
}

test("the checks run from the worktree root with the ticket and base in the environment", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "low" }, { type: "run_finished", status: "success" }]);
  const report = join(h.dir, "checks-env.txt");
  await h.checks(script(report, 0));

  await h.run();

  assert.equal(await readFile(report, "utf8"), `MDT-1 main ${worktreePath(h.root, MDT1)}\n`);
  assert.equal(await h.phase(), "done");
  assert.match(await h.checksLog(), /\$ git fetch origin main[\s\S]*\$ sh \.issues\/checks\.sh\ncheck(ed|ing) the limit/);
  assert.match(await h.checksLog(), /checks\.sh passed/);
});

test("a failed check keeps the pull request shut and sends the ticket back for another round", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "low" }, { type: "run_finished", status: "success" }]);
  await h.checks(`#!/bin/sh\necho "2 of 128 tests fail in api/limit.test.ts" >&2\nexit 1\n`);

  await h.run();

  const job = await h.job();
  assert.equal(job.status, "working", "the ticket is back with its agent");
  assert.equal(await h.phase(), "todo");
  assert.equal(job.round, 2);
  assert.equal(job.pr, undefined);
  assert.deepEqual(
    job.events.map((event) => event.type).slice(-2),
    ["checks", "round_started"],
  );
  assert.deepEqual(job.checksByRound, new Map([[1, { status: "failed", note: ".issues/checks.sh failed (exit 1): 2 of 128 tests fail in api/limit.test.ts" }]]));
  assert.deepEqual(commands(await h.gh()), ["repo view"], "nothing is pushed or opened");
  assert.deepEqual(await gitBranches(h.origin), ["main"]);
  assert.equal(await hasWorktree(h.root, MDT1), true);
  assert.match(await h.checksLog(), /2 of 128 tests fail in api\/limit\.test\.ts/);
});

test("a checks failure with no rounds left finishes the run failed and leaves the ticket where it is", async () => {
  const h = await harness();
  await h.ready([
    { type: "rated", risk: "low" },
    { type: "round_started" },
    { type: "round_started" },
    { type: "run_finished", status: "success" },
  ]);
  await h.checks("#!/bin/sh\necho 'tsc: 1 error'\nexit 2\n");

  await h.run();

  const job = await h.job();
  assert.equal(job.round, 3, "max_rounds is 3, so there is no fourth round");
  assert.equal(job.status, "failed");
  assert.equal(await h.phase(), "todo");
  assert.equal(job.pr, undefined);
  assert.deepEqual(
    job.events.map((event) => event.type).slice(-2),
    ["checks", "run_finished"],
  );
  assert.equal(job.events.findLast((event) => event.type === "run_finished")?.note, ".issues/checks.sh failed (exit 2): tsc: 1 error");
});

test("a project with no checks script notes it and delivers anyway", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "low" }, { type: "run_finished", status: "success" }]);

  await h.run();

  const job = await h.job();
  assert.equal(await h.phase(), "done");
  assert.deepEqual(job.checksByRound, new Map());
  assert.equal(job.events.find((event) => event.type === "note")?.text, "delivery: no .issues/checks.sh in the worktree, so no checks ran");
});

test("a base that no longer merges fails the checks with the conflicting files and leaves the worktree clean", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "low" }, { type: "run_finished", status: "success" }]);
  await writeFile(join(h.dir, "limit.ts"), "export const limit = 50;\n");
  await gitCommit(h.dir, ["limit.ts"], "set the limit on main");
  await git(h.dir, ["push", "-q", "origin", "main:refs/heads/main"]);

  await h.run();

  const job = await h.job();
  assert.equal(job.status, "working");
  assert.equal(job.pr, undefined);
  assert.deepEqual(job.checksByRound, new Map([[1, { status: "failed", note: "origin/main does not merge cleanly: limit.ts" }]]));
  assert.equal(await git(worktreePath(h.root, MDT1), ["status", "--porcelain"]), "", "the merge was aborted");
  assert.match(await h.checksLog(), /conflicting files: limit\.ts/);
});

test("checks that outlive the timeout are killed with their children and fail", async () => {
  const h = await harness(QUICK_CHECKS);
  await h.ready([{ type: "rated", risk: "low" }, { type: "run_finished", status: "success" }]);
  const pidFile = join(h.dir, "checks.pid");
  await h.checks(`#!/bin/sh\necho $$ > '${pidFile}'\nsleep 30\n`);

  const started = Date.now();
  await h.run();

  assert.ok(Date.now() - started < 20_000, "the runner did not wait for the sleep");
  const job = await h.job();
  assert.deepEqual(job.checksByRound, new Map([[1, { status: "failed", note: ".issues/checks.sh timed out after 0.03 minutes" }]]));
  assert.equal(job.pr, undefined);
  const pid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(Number.isInteger(pid), "the script wrote its pid");
  assert.throws(() => process.kill(pid, 0), "the process group is gone");
});

test("checks the current round already passed are not run again", async () => {
  const h = await harness();
  await h.ready([
    { type: "rated", risk: "low" },
    { type: "run_finished", status: "success" },
    { type: "checks", status: "success" },
  ]);
  await h.checks("#!/bin/sh\nexit 1\n");

  await h.run();

  assert.equal(await h.phase(), "done", "the recorded pass stands, so the failing script never runs");
  assert.equal(await h.checksLog(), "");
  assert.equal((await h.job()).events.filter((event) => event.type === "checks").length, 1);
});

test("a delivery that died between the failed checks and the new round still hands the rework back", async () => {
  const h = await harness();
  await h.ready([
    { type: "rated", risk: "low" },
    { type: "run_finished", status: "success" },
    { type: "checks", status: "failed", note: "npm test: 2 failures" },
  ]);

  await h.run();

  const job = await h.job();
  assert.equal(job.round, 2);
  assert.equal(job.status, "working");
  assert.deepEqual(commands(await h.gh()), ["repo view"]);
  assert.equal(job.events.filter((event) => event.type === "checks").length, 1, "the checks are not rerun to decide the rework");
});

test("a failed check with no session to resume ends the run instead of waiting for an agent", async () => {
  const h = await harness();
  const { meta } = await createTicket(h.root, { title: "Finished by hand" });
  await moveTicket(h.root, meta.id, "todo");
  const worktree = await ensureWorktree(h.root, meta.id);
  await writeFile(join(worktree, "by-hand.ts"), "export const x = 1;\n");
  await gitCommit(worktree, ["by-hand.ts"], "work by hand");
  await appendEvent(h.root, meta.id, { type: "run_started", flow: "/poteto-mode" });
  await appendEvent(h.root, meta.id, { type: "run_finished", status: "success" });
  await h.checks("#!/bin/sh\nexit 1\n");

  await h.run();

  const job = await h.job();
  assert.equal(job.status, "failed", "nothing could resume it, so it does not sit in working");
  assert.equal(job.round, 1);
  assert.equal(await h.phase(), "todo");
});
