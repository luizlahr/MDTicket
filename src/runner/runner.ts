import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { loadBoard, recordEvent, stopRun } from "../core/board.ts";
import { DONE, lastAgentColumn, runSettings } from "../core/config.ts";
import { readEvents } from "../core/jobs.ts";
import { isErrnoCode } from "../core/parse.ts";
import { ticketPath } from "../core/ticket.ts";
import type { Board, BoardTicket, Config, IssuesRoot, TicketId } from "../core/types.ts";
import { CLI_ENTRY } from "../location.ts";
import { checksLogPath, checksScript, tail } from "./checks.ts";
import { claudeArgs, readStreamLine, resumePrompt, settleEvents, startPrompt, type ChecksLog, type StreamFacts } from "./claude.ts";
import { deliver } from "./deliver.ts";
import { wantsDelivery, wantsRun, type Want } from "./trigger.ts";
import { ensureWorktree, removeCleanWorktree, worktreePath } from "./worktree.ts";

const LOG_LINES = 200;
const KILL_GRACE_MS = 5_000;
const NESTED_SESSION_GUARD = "CLAUDECODE";

export interface RunnerOptions {
  readonly root: IssuesRoot;
  readonly env?: NodeJS.ProcessEnv;
  /** Called whenever the queue of tickets waiting for a slot changes. */
  readonly onQueue?: () => void;
}

export interface Runner {
  reconcile(board: Board): void;
  refresh(): void;
  /** Tickets that want a run and are waiting for a slot under max_parallel, in line order. */
  queue(): readonly TicketId[];
  stop(id: TicketId): Promise<void>;
  close(): Promise<void>;
}

type Child = ChildProcessByStdio<null, Readable, Readable>;

interface Exit {
  readonly facts: StreamFacts;
  readonly reason: string;
  readonly stderr: string;
  readonly log: readonly string[];
}

type Slot =
  | { readonly state: "queued" }
  | { readonly state: "spawning"; readonly spawned: Promise<void> }
  | { readonly state: "running"; readonly child: Child; readonly exited: Promise<Exit> }
  | { readonly state: "settling" };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function report(error: unknown): void {
  process.stderr.write(`mdticket runner: ${message(error)}\n`);
}

function quote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** What the agent is shown of a failed checks run when it is resumed to fix it. */
async function readChecksLog(root: IssuesRoot, id: TicketId): Promise<ChecksLog> {
  const path = checksLogPath(root, id);
  return { path, tail: tail(await readFile(path, "utf8").catch(() => "")) };
}

async function writeShim(root: IssuesRoot): Promise<string> {
  const dir = join(root, ".jobs", "bin");
  const path = join(dir, "mdticket");
  const temp = `${path}.${randomUUID()}.tmp`;
  await mkdir(dir, { recursive: true });
  await writeFile(temp, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(CLI_ENTRY)} "$@"\n`, { mode: 0o755 });
  await rename(temp, path);
  return dir;
}

function watch(child: Child): Promise<Exit> {
  const log: string[] = [];
  let facts: StreamFacts = {};
  let stderr = "";
  const keep = (line: string): void => {
    log.push(line);
    if (log.length > LOG_LINES) log.shift();
  };
  createInterface({ input: child.stdout }).on("line", (line) => {
    keep(line);
    facts = readStreamLine(facts, line);
  });
  createInterface({ input: child.stderr }).on("line", (line) => {
    keep(`[stderr] ${line}`);
    if (line.trim() !== "") stderr = line.trim();
  });
  return new Promise((resolve) => {
    const done = (reason: string): void => resolve({ facts, reason, stderr, log });
    child.once("error", (error) => done(`could not start claude: ${error.message}`));
    child.once("close", (code, signal) => done(signal === null ? `claude exited with code ${code}` : `claude was killed by ${signal}`));
  });
}

function signalGroup(child: Child, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (!isErrnoCode(error, "ESRCH")) throw error;
  }
}

function terminate(child: Child, exited: Promise<Exit>): void {
  signalGroup(child, "SIGTERM");
  const timer = setTimeout(() => signalGroup(child, "SIGKILL"), KILL_GRACE_MS);
  void exited.finally(() => clearTimeout(timer));
}

export function startRunner({ root, env = process.env, onQueue }: RunnerOptions): Runner {
  const claudeBin = env["MDTICKET_CLAUDE_BIN"] || "claude";
  const ghBin = env["MDTICKET_GH_BIN"] || "gh";
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key !== NESTED_SESSION_GUARD));
  const slots = new Map<TicketId, Slot>();
  const launches = new Set<Promise<void>>();
  const chores = new Set<TicketId>();
  const delivered = new Set<TicketId>();
  const swept = new Set<TicketId>();
  let closing = false;
  let queued = "";
  let pendingRefresh: Promise<void> | undefined;
  let git: Promise<unknown> = Promise.resolve();

  const serializeGit = <T>(task: () => Promise<T>): Promise<T> => {
    const next = git.then(task);
    git = next.catch(() => undefined);
    return next;
  };

  const refresh = (): void => {
    pendingRefresh ??= Promise.resolve()
      .then(async () => {
        pendingRefresh = undefined;
        reconcile(await loadBoard(root));
      })
      .catch(report);
  };

  function queue(): TicketId[] {
    return [...slots].flatMap(([id, slot]) => (slot.state === "queued" ? [id] : []));
  }

  function announceQueue(): void {
    const line = queue().join(",");
    if (line === queued) return;
    queued = line;
    onQueue?.();
  }

  function reconcile(board: Board): void {
    if (closing) return;
    const wanted = new Set(board.tickets.flatMap((t) => (wantsRun(board.config, t) === undefined ? [] : [t.meta.id])));
    for (const [id, slot] of slots) if (slot.state === "queued" && !wanted.has(id)) slots.delete(id);
    for (const id of wanted) if (!slots.has(id)) slots.set(id, { state: "queued" });
    pump(board.config.max_parallel);
    for (const ticket of board.tickets) {
      const { id, phase } = ticket.meta;
      if (wantsDelivery(board.config, ticket)) {
        if (!delivered.has(id) && !slots.has(id)) {
          delivered.add(id);
          chore(id, () => deliverRun(id));
        }
        continue;
      }
      /** A delivery that sent the ticket back for another round delivers it again when that round succeeds. */
      delivered.delete(id);
      if (phase === DONE && !swept.has(id)) {
        swept.add(id);
        chore(id, () => removeCleanWorktree(root, id));
      }
    }
  }

  function pump(maxParallel: number): void {
    let active = [...slots.values()].filter((slot) => slot.state === "spawning" || slot.state === "running").length;
    for (const [id, slot] of slots) {
      if (active >= maxParallel) break;
      if (slot.state !== "queued") continue;
      active += 1;
      const launch: Promise<void> = launchRun(id).finally(() => launches.delete(launch));
      launches.add(launch);
    }
    announceQueue();
  }

  /** Delivers the ticket as it is now, in case it moved while this errand waited its turn. */
  async function deliverRun(id: TicketId): Promise<void> {
    const board = await loadBoard(root);
    const ticket = board.tickets.find((t) => t.meta.id === id);
    if (ticket === undefined || closing || !wantsDelivery(board.config, ticket)) return;
    await deliver({ root, config: board.config, ghBin, env }, ticket);
  }

  /** Runs one git-backed errand per ticket at a time, in line behind every other git command. */
  function chore(id: TicketId, work: () => Promise<void>): void {
    if (chores.has(id)) return;
    chores.add(id);
    const task: Promise<void> = serializeGit(work)
      .catch(report)
      .finally(() => {
        chores.delete(id);
        launches.delete(task);
      });
    launches.add(task);
  }

  async function launchRun(id: TicketId): Promise<void> {
    const spawned = Promise.withResolvers<void>();
    slots.set(id, { state: "spawning", spawned: spawned.promise });
    try {
      const board = await loadBoard(root);
      const ticket = board.tickets.find((t) => t.meta.id === id);
      const want = ticket === undefined || closing ? undefined : wantsRun(board.config, ticket);
      if (ticket !== undefined && want !== undefined) await execute(board.config, ticket, want, spawned);
    } catch (error) {
      report(error);
    } finally {
      spawned.resolve();
      slots.delete(id);
      if (!closing) refresh();
    }
  }

  async function execute(config: Config, ticket: BoardTicket, want: Want, spawned: PromiseWithResolvers<void>): Promise<void> {
    const { id, phase } = ticket.meta;
    const settings = runSettings(config, phase);
    const cwd = worktreePath(root, id);
    const session = want.kind === "start" ? randomUUID() : want.session;
    const context = config.columns.find((column) => column.name === phase)?.context;
    const prompt =
      want.kind === "start"
        ? startPrompt({
            command: want.command,
            id,
            ticketFile: ticketPath(root, id),
            checksScript: checksScript(root),
            rate: ticket.job.risk === undefined && phase === config.intake,
            reviews: config.reviews,
            maxRounds: config.max_rounds,
            delivers: phase === lastAgentColumn(config),
            ...(context === undefined ? {} : { context }),
          })
        : resumePrompt(id, ticket.job.events, await readChecksLog(root, id));
    const args = claudeArgs({
      prompt,
      session: { kind: want.kind, id: session },
      settings,
      permissionMode: config.permission_mode,
      allowedTools: config.allowed_tools ?? [],
    });
    await recordEvent(
      root,
      id,
      want.kind === "start"
        ? {
            type: "run_started",
            phase: want.phase,
            flow: want.command,
            session,
            worktree: cwd,
            ...(settings.model === undefined ? {} : { model: settings.model }),
          }
        : { type: "run_resumed", session },
    );

    let exit: Exit;
    try {
      await serializeGit(() => ensureWorktree(root, id));
      const bin = await writeShim(root);
      const child = spawn(claudeBin, args, {
        cwd,
        env: { ...childEnv, MDTICKET_ROOT: root, PATH: `${bin}${delimiter}${env["PATH"] ?? ""}` },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = watch(child);
      slots.set(id, { state: "running", child, exited });
      spawned.resolve();
      exit = await exited;
    } catch (error) {
      exit = { facts: {}, reason: message(error), stderr: "", log: [] };
    }

    slots.set(id, { state: "settling" });
    const header = [`# ${new Date().toISOString()} ${want.kind} session ${session} in ${cwd}`, `# ${claudeBin} ${args.slice(2).join(" ")}`, `# ${exit.reason}`];
    await writeFile(join(root, ".jobs", `${id}.log`), `${[...header, ...exit.log].join("\n")}\n`).catch(report);
    if (closing) return;
    const outcome = {
      facts: exit.facts,
      failure: exit.stderr || exit.reason,
      ...(settings.model === undefined ? {} : { requestedModel: settings.model }),
    };
    for (const event of settleEvents(await readEvents(root, id), outcome)) await recordEvent(root, id, event);
  }

  refresh();

  return {
    reconcile,
    refresh,
    queue,
    async stop(id) {
      const slot = slots.get(id);
      if (slot?.state === "spawning") await slot.spawned;
      const current = slots.get(id);
      if (current?.state === "queued") slots.set(id, { state: "settling" });
      try {
        await stopRun(root, id);
      } finally {
        if (current?.state === "queued") {
          slots.delete(id);
          refresh();
        }
      }
      if (current?.state === "running") terminate(current.child, current.exited);
    },
    async close() {
      closing = true;
      for (const [id, slot] of slots) if (slot.state === "queued") slots.delete(id);
      await Promise.all([...slots.values()].flatMap((slot) => (slot.state === "spawning" ? [slot.spawned] : [])));
      for (const slot of slots.values()) if (slot.state === "running") terminate(slot.child, slot.exited);
      await Promise.all(launches);
    },
  };
}
