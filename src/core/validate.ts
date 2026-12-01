import { unknownPhase } from "./board.ts";
import { loadConfig } from "./config.ts";
import { MdtError } from "./parse.ts";
import { checkTemplate, listTicketIds, readTicket } from "./ticket.ts";
import type { IssuesRoot, TicketFile } from "./types.ts";

export async function validateProject(root: IssuesRoot): Promise<string[]> {
  const problems: string[] = [];
  const attempt = async <T>(load: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await load();
    } catch (error) {
      if (!(error instanceof MdtError)) throw error;
      problems.push(error.message);
      return undefined;
    }
  };

  const config = await attempt(() => loadConfig(root));
  if (config !== undefined) await attempt(() => checkTemplate(root, config));
  const ids = await listTicketIds(root);
  const tickets: TicketFile[] = [];
  for (const id of ids) {
    const ticket = await attempt(() => readTicket(root, id));
    if (ticket !== undefined) tickets.push(ticket);
  }

  const known = new Set<string>(ids);
  for (const { path, meta } of tickets) {
    if (config !== undefined && !config.columns.some((column) => column.name === meta.phase)) {
      problems.push(`${path}: ${unknownPhase(config, meta.phase).message}`);
    }
    const missing = [...meta.depends_on, ...(meta.parent === undefined ? [] : [meta.parent])].filter((id) => !known.has(id));
    if (missing.length > 0) problems.push(`${path}: refers to tickets that do not exist: ${missing.join(", ")}`);
  }
  return problems;
}
