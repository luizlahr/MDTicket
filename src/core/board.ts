import { lastAgentColumn, loadConfig } from "./config.ts";
import { appendEvent, fold, readEvents, type JobEventInput } from "./jobs.ts";
import { MdtError } from "./parse.ts";
import { listTicketIds, readTicket, requireTicket, updateTicket } from "./ticket.ts";
import type { Board, BoardTicket, Config, InvalidTicket, IssuesRoot, JobState, TicketFile, TicketId } from "./types.ts";

async function loadEntry(root: IssuesRoot, id: TicketId): Promise<(TicketFile & { readonly job: JobState }) | InvalidTicket> {
  try {
    const [ticket, events] = await Promise.all([readTicket(root, id), readEvents(root, id)]);
    return { ...ticket, job: fold(events) };
  } catch (error) {
    if (error instanceof MdtError) return { id, error: error.message };
    throw error;
  }
}

export async function loadBoard(root: IssuesRoot): Promise<Board> {
  const config = await loadConfig(root);
  const entries = await Promise.all((await listTicketIds(root)).map((id) => loadEntry(root, id)));
  const loaded = entries.flatMap((entry) => ("job" in entry ? [entry] : []));
  const invalid = entries.flatMap((entry) => ("error" in entry ? [entry] : []));
  const done = config.columns[config.columns.length - 1]?.name;
  const phases = new Map(loaded.map((ticket) => [ticket.meta.id, ticket.meta.phase]));
  const tickets = loaded.map((ticket) => ({
    ...ticket,
    blockedBy: ticket.meta.depends_on.filter((dep) => phases.get(dep) !== done),
  }));
  return { config, tickets, invalid };
}

export function findTicket(board: Board, id: TicketId): BoardTicket {
  const ticket = board.tickets.find((t) => t.meta.id === id);
  if (ticket !== undefined) return ticket;
  const invalid = board.invalid.find((t) => t.id === id);
  if (invalid !== undefined) throw new MdtError("invalid_ticket", invalid.error);
  throw new MdtError("ticket_not_found", `ticket ${id} does not exist`);
}

export function unknownPhase(config: Config, phase: string): MdtError {
  const names = config.columns.map((column) => column.name).join(", ");
  return new MdtError("unknown_phase", `"${phase}" is not a column (columns: ${names})`);
}

export async function moveTicket(root: IssuesRoot, id: TicketId, phase: string, by?: string): Promise<TicketFile> {
  const config = await loadConfig(root);
  const column = config.columns.find((c) => c.name === phase);
  if (column === undefined) throw unknownPhase(config, phase);
  const ticket = await readTicket(root, id);
  if (ticket.meta.phase === column.name) return ticket;
  if (fold(await readEvents(root, id)).status === "working") {
    throw new MdtError("ticket_working", `${id} is being worked by an agent; it can move once the run finishes`);
  }
  const moved = await updateTicket(root, id, { meta: { phase: column.name } });
  await appendEvent(root, id, { type: "moved", from: ticket.meta.phase, to: column.name, ...(by === undefined ? {} : { by }) });
  return moved;
}

export async function advance(root: IssuesRoot, id: TicketId): Promise<TicketFile> {
  const config = await loadConfig(root);
  const ticket = await readTicket(root, id);
  const index = config.columns.findIndex((c) => c.name === ticket.meta.phase);
  if (index === -1) throw unknownPhase(config, ticket.meta.phase);
  const next = config.columns[index + 1];
  return next === undefined ? ticket : moveTicket(root, id, next.name, "auto-advance");
}

export interface Recorded {
  readonly job: JobState;
  readonly moved?: TicketFile;
}

/**
 * A run that succeeds hands the ticket to the next column, except in the last agent column:
 * there the runner delivers the work as a pull request and moves the ticket itself.
 */
async function advanceAfterRun(root: IssuesRoot, id: TicketId): Promise<TicketFile | undefined> {
  const [config, ticket] = await Promise.all([loadConfig(root), readTicket(root, id)]);
  return ticket.meta.phase === lastAgentColumn(config) ? undefined : advance(root, id);
}

export async function recordEvent(root: IssuesRoot, id: TicketId, input: JobEventInput): Promise<Recorded> {
  await requireTicket(root, id);
  const event = await appendEvent(root, id, input);
  const moved = event.type === "run_finished" && event.status === "success" ? await advanceAfterRun(root, id) : undefined;
  const job = fold(await readEvents(root, id));
  return moved === undefined ? { job } : { job, moved };
}

export async function stopRun(root: IssuesRoot, id: TicketId): Promise<JobState> {
  await requireTicket(root, id);
  const job = fold(await readEvents(root, id));
  if (job.status !== "working" && job.status !== "waiting") return job;
  return (await recordEvent(root, id, { type: "run_finished", status: "failed", note: "stopped by human" })).job;
}
