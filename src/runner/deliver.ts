import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { moveTicket, recordEvent } from "../core/board.ts";
import { DONE, NEED_HUMAN } from "../core/config.ts";
import { UNRATED_RISK } from "../core/jobs.ts";
import { isNonEmptyString, isRecord } from "../core/parse.ts";
import type { BoardTicket, Config, IssuesRoot, JobState, PullRequest, RiskLevel, TicketId } from "../core/types.ts";
import { runChecks } from "./checks.ts";
import { branchName, git, removeWorktree, worktreeIsDirty } from "./worktree.ts";

/** Risk levels the runner merges on its own. Anything else waits for a human. */
const MERGED_LEVELS: readonly RiskLevel[] = ["low", "medium"];
const PR_URL = /\/pull\/(\d+)(?:[/?#]|$)/;

export interface Delivery {
  readonly root: IssuesRoot;
  readonly config: Config;
  readonly ghBin: string;
  readonly env?: NodeJS.ProcessEnv;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function gh({ ghBin, env }: Delivery, cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(ghBin, args, { cwd, ...(env === undefined ? {} : { env }) }, (error, stdout, stderr) => {
      if (error === null) return resolve(stdout.trim());
      const reason = stderr.trim().split("\n").at(-1)?.trim() || error.message;
      reject(new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${reason}`));
    });
  });
}

function riskLine({ job }: BoardTicket): string {
  const level = job.risk?.level ?? UNRATED_RISK;
  if (job.risk === undefined) return `${level} (the run finished without rating it)`;
  return job.risk.note === undefined ? level : `${level} (${job.risk.note})`;
}

function pullRequestBody(ticket: BoardTicket): string {
  const { job, meta } = ticket;
  const reviews = job.reviewsByRound.get(job.round) ?? [];
  return [
    `Ticket: ${meta.id} ${meta.title}`,
    `Risk: ${riskLine(ticket)}`,
    ...(reviews.length === 0
      ? []
      : [
          "",
          `Reviews, round ${job.round}:`,
          ...reviews.map(({ name, status, note }) => `- ${name}: ${status}${note === undefined ? "" : ` (${note})`}`),
        ]),
    "",
    "Opened by the MDTicket runner.",
  ].join("\n");
}

function pullRequestFrom(output: string): PullRequest | undefined {
  const line = output
    .split("\n")
    .map((text) => text.trim())
    .findLast((text) => PR_URL.test(text));
  const number = Number(PR_URL.exec(line ?? "")?.[1]);
  return line === undefined || !Number.isInteger(number) ? undefined : { url: line, number, merged: false };
}

/** The pull request gh already has for this branch, so a delivery that died after `pr create` does not open a second one. */
async function existingPullRequest(delivery: Delivery, repo: string, branch: string): Promise<PullRequest | undefined> {
  const shown = await gh(delivery, repo, ["pr", "view", branch, "--json", "url"]).catch(() => "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(shown);
  } catch {
    return undefined;
  }
  const url = isRecord(parsed) && isNonEmptyString(parsed["url"]) ? parsed["url"] : "";
  return pullRequestFrom(url);
}

/** The branch a pull request targets: the default branch GitHub reports, else the one this checkout is on. */
async function baseBranch(delivery: Delivery, repo: string): Promise<string> {
  const shown = await gh(delivery, repo, ["repo", "view", "--json", "defaultBranchRef"]).catch(() => "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(shown);
  } catch {
    parsed = undefined;
  }
  const ref = isRecord(parsed) ? parsed["defaultBranchRef"] : undefined;
  const named = isRecord(ref) && isNonEmptyString(ref["name"]) ? ref["name"] : undefined;
  return named ?? (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]));
}

async function openPullRequest(delivery: Delivery, ticket: BoardTicket, base: string): Promise<PullRequest> {
  const { root } = delivery;
  const { id, title } = ticket.meta;
  const repo = dirname(root);
  const branch = branchName(id);
  const create = ["pr", "create", "--base", base, "--head", branch, "--title", `${id}: ${title}`, "--body", pullRequestBody(ticket)];
  const created = (await existingPullRequest(delivery, repo, branch)) ?? pullRequestFrom(await gh(delivery, repo, create));
  if (created === undefined) throw new Error("gh pr create printed no pull request url");
  await recordEvent(root, id, { type: "pr_opened", url: created.url, number: created.number });
  return created;
}

async function mergePullRequest(delivery: Delivery, id: TicketId, pr: PullRequest): Promise<void> {
  const { root } = delivery;
  const dirty = await worktreeIsDirty(root, id);
  if (dirty) await recordEvent(root, id, { type: "note", text: "delivery: dropped uncommitted changes left in the worktree" });
  await removeWorktree(root, id, dirty);
  await gh(delivery, dirname(root), ["pr", "merge", String(pr.number), "--squash", "--delete-branch"]);
  await recordEvent(root, id, { type: "merged" });
}

async function handToHuman(root: IssuesRoot, id: TicketId, note: string): Promise<void> {
  await recordEvent(root, id, { type: "note", text: note });
  await moveTicket(root, id, NEED_HUMAN, "delivery");
}

/**
 * Sends a failed check back to the agent for another round, which the runner resumes. Without a
 * session to resume, or with the rounds used up, the run ends failed and the ticket stays put.
 */
async function rework({ root, config }: Delivery, id: TicketId, job: JobState, note: string): Promise<void> {
  const again = job.session !== undefined && job.round < config.max_rounds;
  await recordEvent(root, id, again ? { type: "round_started" } : { type: "run_finished", status: "failed", note });
}

/**
 * Runs the project's own checks on what will merge, before anything is pushed. True when delivery
 * may go on: the checks passed, or the project has none. False when the ticket went back to its
 * agent instead, which the runner resumes with the failure.
 */
async function gateOnChecks(delivery: Delivery, ticket: BoardTicket, base: string): Promise<boolean> {
  const { root, config, env } = delivery;
  const { id } = ticket.meta;
  const { job } = ticket;
  const recorded = job.checksByRound.get(job.round);
  if (recorded?.status === "success") return true;
  if (recorded?.status === "failed") {
    await rework(delivery, id, job, recorded.note ?? "the checks failed");
    return false;
  }
  const result = await runChecks({
    root,
    id,
    base,
    timeoutMinutes: config.checks_timeout_minutes,
    ...(env === undefined ? {} : { env }),
  });
  if (result.kind === "missing") {
    await recordEvent(root, id, { type: "note", text: `delivery: ${result.note}` });
    return true;
  }
  if (result.kind === "success") {
    await recordEvent(root, id, { type: "checks", status: "success" });
    return true;
  }
  await recordEvent(root, id, { type: "checks", status: "failed", note: result.note });
  await rework(delivery, id, job, result.note);
  return false;
}

/**
 * Delivers a finished ticket: run the project's checks, push the branch, open a pull request, then
 * merge low and medium risk and leave anything riskier for a human. Every step skips work its events
 * already record, so a delivery the runner lost halfway can run again, and any failure hands the
 * ticket to a human.
 */
export async function deliver(delivery: Delivery, ticket: BoardTicket): Promise<void> {
  const { root } = delivery;
  const { id } = ticket.meta;
  const level = ticket.job.risk?.level ?? UNRATED_RISK;
  try {
    const repo = dirname(root);
    const base = await baseBranch(delivery, repo);
    const branch = branchName(id);
    /** A merged pull request has already taken the work; its branch and worktree are gone. */
    if (ticket.job.pr?.merged !== true) {
      if (!(await gateOnChecks(delivery, ticket, base))) return;
      await git(repo, ["push", "origin", `${branch}:refs/heads/${branch}`]);
    }
    const pr = ticket.job.pr ?? (await openPullRequest(delivery, ticket, base));
    if (!MERGED_LEVELS.includes(level)) {
      await handToHuman(root, id, `delivery: ${riskLine(ticket)} risk, so a human merges or closes ${pr.url}`);
      return;
    }
    if (!pr.merged) await mergePullRequest(delivery, id, pr);
    await moveTicket(root, id, DONE, "delivery");
  } catch (error) {
    await handToHuman(root, id, `delivery: ${message(error)}`);
  }
}
