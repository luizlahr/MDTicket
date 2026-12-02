import { spawn } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { CHECKS } from "../core/init.ts";
import { isErrnoCode } from "../core/parse.ts";
import type { IssuesRoot, TicketId } from "../core/types.ts";
import { git, worktreePath } from "./worktree.ts";

const NOTE_LIMIT = 200;
const KILL_GRACE_MS = 5_000;
const OUTPUT_LIMIT = 1_000_000;
export const TAIL_LINES = 80;

/** The file the full output of a ticket's checks run lands in. */
export function checksLogPath(root: IssuesRoot, id: TicketId): string {
  return join(root, ".jobs", `${id}.checks.log`);
}

/** The script `sh` runs, as a path relative to the worktree root. */
export function checksScript(root: IssuesRoot): string {
  return join(basename(root), CHECKS);
}

export interface ChecksRequest {
  readonly root: IssuesRoot;
  readonly id: TicketId;
  /** The branch the pull request targets, merged in before the script runs. */
  readonly base: string;
  readonly timeoutMinutes: number;
  readonly env?: NodeJS.ProcessEnv;
}

export type ChecksResult =
  /** The project has no checks script, so nothing gates this ticket. */
  | { readonly kind: "missing"; readonly note: string }
  | { readonly kind: "success" }
  | { readonly kind: "failed"; readonly note: string };

/** Keeps the output of a run, dropping the oldest of a runaway script instead of filling memory. */
function collector(limit: number) {
  const chunks: string[] = [];
  let size = 0;
  let dropped = false;
  return {
    add(chunk: string): void {
      chunks.push(chunk);
      size += chunk.length;
      while (size > limit && chunks.length > 1) {
        const oldest = chunks.shift();
        size -= oldest === undefined ? 0 : oldest.length;
        dropped = true;
      }
    },
    text(): string {
      return `${dropped ? "[earlier output dropped]\n" : ""}${chunks.join("")}`;
    },
  };
}

function note(reason: string, first: string | undefined): string {
  const text = first === undefined ? reason : `${reason}: ${first}`;
  return text.length > NOTE_LIMIT ? `${text.slice(0, NOTE_LIMIT - 1)}…` : text;
}

function firstLine(chunk: string): string | undefined {
  return chunk
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "");
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/**
 * Brings `origin/<base>` into the ticket branch so the checks test what will merge. Returns the
 * conflicting files when the merge cannot be made, having left the worktree as it was.
 */
async function syncWithBase(worktree: string, base: string, add: (text: string) => void): Promise<readonly string[] | undefined> {
  add(`$ git fetch origin ${base}\n`);
  add(`${await git(worktree, ["fetch", "origin", base])}\n`);
  add(`$ git merge --no-edit origin/${base}\n`);
  try {
    add(`${await git(worktree, ["merge", "--no-edit", `origin/${base}`])}\n`);
    return undefined;
  } catch (error) {
    const conflicting = await git(worktree, ["diff", "--name-only", "--diff-filter=U"]).catch(() => "");
    const files = conflicting.split("\n").filter((line) => line !== "");
    add(`${error instanceof Error ? error.message : String(error)}\n`);
    if (files.length === 0) throw error;
    await git(worktree, ["merge", "--abort"]);
    add(`conflicting files: ${files.join(", ")}\n`);
    return files;
  }
}

interface Exit {
  readonly code: number | null;
  readonly timedOut: boolean;
}

function runScript(request: ChecksRequest, worktree: string, script: string, add: (text: string) => void): Promise<Exit> {
  const { id, base, timeoutMinutes, env = process.env } = request;
  const child = spawn("sh", [script], {
    cwd: worktree,
    env: { ...env, MDTICKET_TICKET: id, MDTICKET_BASE: base },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", add);
  child.stderr.setEncoding("utf8").on("data", add);
  return new Promise((resolve) => {
    let timedOut = false;
    let grace: NodeJS.Timeout | undefined;
    const signalGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (!isErrnoCode(error, "ESRCH")) throw error;
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup("SIGTERM");
      grace = setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
    }, timeoutMinutes * 60_000);
    const done = (exit: Exit): void => {
      clearTimeout(timer);
      clearTimeout(grace);
      resolve(exit);
    };
    child.once("error", (error) => {
      add(`${error.message}\n`);
      done({ code: null, timedOut });
    });
    child.once("close", (code) => done({ code, timedOut }));
  });
}

/**
 * Syncs the ticket's worktree with the base branch and runs the project's own `.issues/checks.sh`
 * there. The full output goes to the ticket's checks log; the result carries one line for the board.
 */
export async function runChecks(request: ChecksRequest): Promise<ChecksResult> {
  const { root, id, base, timeoutMinutes } = request;
  const worktree = worktreePath(root, id);
  const script = checksScript(root);
  const output = collector(OUTPUT_LIMIT);
  output.add(`# ${new Date().toISOString()} ${id} checks against origin/${base}\n`);
  const log = checksLogPath(root, id);
  const save = async (): Promise<void> => {
    await mkdir(join(root, ".jobs"), { recursive: true });
    await writeFile(log, output.text());
  };

  const conflicts = await syncWithBase(worktree, base, output.add).catch(async (error: unknown) => {
    await save();
    throw error;
  });
  if (conflicts !== undefined) {
    await save();
    return { kind: "failed", note: `origin/${base} does not merge cleanly: ${conflicts.join(", ")}` };
  }
  if (!(await exists(join(worktree, script)))) {
    await save();
    return { kind: "missing", note: `no ${script} in the worktree, so no checks ran` };
  }

  output.add(`$ sh ${script}\n`);
  let said: string | undefined;
  const exit = await runScript(request, worktree, script, (chunk) => {
    output.add(chunk);
    said ??= firstLine(chunk);
  });
  const reason = exit.timedOut
    ? `${script} timed out after ${timeoutMinutes} minutes`
    : `${script} failed (exit ${exit.code ?? "unknown"})`;
  output.add(`# ${exit.timedOut || exit.code !== 0 ? reason : `${script} passed`}\n`);
  await save();
  if (exit.timedOut) return { kind: "failed", note: reason };
  return exit.code === 0 ? { kind: "success" } : { kind: "failed", note: note(reason, said) };
}

/** The last lines of a ticket's checks log, for the prompt that asks the agent to fix them. */
export function tail(text: string, lines = TAIL_LINES): string {
  return text.split("\n").filter((line) => line !== "").slice(-lines).join("\n");
}
