import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureIgnored } from "../core/jobs.ts";
import { isErrnoCode, isFiniteNumber, isNonEmptyString, isRecord } from "../core/parse.ts";
import type { IssuesRoot } from "../core/types.ts";

const ANSWER_TIMEOUT_MS = 2_000;

interface BoardFile {
  readonly pid: number;
  readonly url: string;
}

function boardPath(root: IssuesRoot): string {
  return join(root, ".jobs", "board.json");
}

async function readBoardFile(root: IssuesRoot): Promise<BoardFile | undefined> {
  let text: string;
  try {
    text = await readFile(boardPath(root), "utf8");
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isFiniteNumber(parsed["pid"]) || !isNonEmptyString(parsed["url"])) return undefined;
  return { pid: parsed["pid"], url: parsed["url"] };
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoCode(error, "EPERM");
  }
}

async function answers(url: string): Promise<boolean> {
  try {
    return (await fetch(`${url}/api/board`, { signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS) })).ok;
  } catch {
    return false;
  }
}

/**
 * The url of the board already serving this project, if one is. A file left behind by a dead or
 * silent board is not one, so the next `mdticket serve` replaces it.
 */
export async function liveBoardUrl(root: IssuesRoot): Promise<string | undefined> {
  const file = await readBoardFile(root);
  if (file === undefined || !running(file.pid)) return undefined;
  return (await answers(file.url)) ? file.url : undefined;
}

export async function claimBoard(root: IssuesRoot, url: string): Promise<void> {
  await mkdir(join(root, ".jobs"), { recursive: true });
  await ensureIgnored(root, ".jobs");
  writeFileSync(boardPath(root), `${JSON.stringify({ pid: process.pid, url } satisfies BoardFile)}\n`);
}

/** Drops this process's claim, leaving another board's claim alone. Synchronous, so an exit handler can call it. */
export function releaseBoard(root: IssuesRoot): void {
  try {
    const parsed: unknown = JSON.parse(readFileSync(boardPath(root), "utf8"));
    if (isRecord(parsed) && parsed["pid"] === process.pid) unlinkSync(boardPath(root));
  } catch {
    // no readable claim here, so there is nothing of ours to clean up
  }
}
