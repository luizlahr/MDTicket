import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadBoard, moveTicket } from "../core/board.ts";
import { appendEvent, fold, readEvents, type JobEventInput } from "../core/jobs.ts";
import { createTicket, parseTicketId, readTicket } from "../core/ticket.ts";
import type { BoardTicket, IssuesRoot, JobState, TicketId } from "../core/types.ts";
import type { FakeGh, FakeGhCall, FakeGhPr } from "../test/fake-gh.ts";
import { addOrigin, gitBranches, gitCommit, gitProject } from "../test/project.ts";
import { deliver } from "./deliver.ts";
import { ensureWorktree, hasWorktree, worktreePath } from "./worktree.ts";

const FAKE = fileURLToPath(new URL("../test/fake-gh.ts", import.meta.url));
const MDT1 = parseTicketId("MDT-1");

interface Harness {
  readonly root: IssuesRoot;
  readonly origin: string;
  ready(events: readonly JobEventInput[]): Promise<void>;
  plan(gh: FakeGh): Promise<void>;
  openPr(branch: string, pr: FakeGhPr): Promise<void>;
  run(id?: TicketId): Promise<void>;
  gh(): Promise<FakeGhCall[]>;
  job(id?: TicketId): Promise<JobState>;
  phase(id?: TicketId): Promise<string>;
}

async function harness(): Promise<Harness> {
  const { dir, root } = await gitProject();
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
    async run(id = MDT1) {
      await deliver({ root, ghBin, env }, await board(id));
    },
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

test("a low-risk ticket is pushed, merged and moved to done", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "low", note: "one new file" }, { type: "run_finished", status: "success" }]);

  await h.run();

  const job = await h.job();
  assert.equal(await h.phase(), "done");
  assert.deepEqual(job.pr, { url: "https://github.com/acme/app/pull/7", number: 7, merged: true });
  assert.deepEqual(
    job.events.map((event) => event.type),
    ["moved", "run_started", "rated", "run_finished", "pr_opened", "merged", "moved"],
  );
  assert.deepEqual(commands(await h.gh()), ["pr view", "pr create", "pr merge"]);
  assert.deepEqual(await gitBranches(h.origin), ["mdticket/MDT-1"]);
  assert.equal(await hasWorktree(h.root, MDT1), false, "the worktree is gone before the branch is deleted");
  const create = (await h.gh()).find((call) => call.args[1] === "create")?.args ?? [];
  assert.equal(create[create.indexOf("--title") + 1], "MDT-1: Rate limit the API");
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
  assert.deepEqual(commands(await h.gh()), ["pr view", "pr create"]);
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

  await deliver({ root, ghBin: join(dir, "missing-gh") }, ticket);

  assert.equal((await readTicket(root, meta.id)).meta.phase, "need-human");
  assert.match(fold(await readEvents(root, meta.id)).events.findLast((e) => e.type === "note")?.text ?? "", /^delivery: git push failed: /);
});

test("delivery skips the steps its events already record, so a resumed delivery opens one pull request", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "low" }, { type: "run_finished", status: "success" }]);
  await h.openPr("mdticket/MDT-1", { url: "https://github.com/acme/app/pull/3", number: 3, merged: false });
  await appendEvent(h.root, MDT1, { type: "pr_opened", url: "https://github.com/acme/app/pull/3", number: 3 });

  await h.run();

  assert.equal(await h.phase(), "done");
  assert.deepEqual(commands(await h.gh()), ["pr merge"]);
  assert.equal((await h.job()).pr?.merged, true);

  await h.run();

  assert.equal(await h.phase(), "done");
  assert.deepEqual(commands(await h.gh()), ["pr merge"]);
  assert.equal((await h.job()).events.filter((event) => event.type === "merged").length, 1);
});

test("uncommitted work left in the worktree is dropped with a note, not silently", async () => {
  const h = await harness();
  await h.ready([{ type: "rated", risk: "low" }, { type: "run_finished", status: "success" }]);
  await writeFile(join(worktreePath(h.root, MDT1), "scratch.txt"), "half an idea\n");

  await h.run();

  assert.equal(await h.phase(), "done");
  assert.equal(await hasWorktree(h.root, MDT1), false);
  assert.match((await h.job()).events.find((event) => event.type === "note")?.text ?? "", /dropped uncommitted changes/);
});
