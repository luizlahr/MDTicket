import { access } from "node:fs/promises";
import { unknownPhase } from "./board.ts";
import { loadConfig } from "./config.ts";
import { CHECKS, checksPath } from "./init.ts";
import { MdtError } from "./parse.ts";
import { checkTemplate, listTicketIds, readTicket } from "./ticket.ts";
import type { IssuesRoot, TicketFile } from "./types.ts";

export interface Validation {
  /** What makes the project unusable until it is fixed. */
  readonly problems: readonly string[];
  /** What works but is worth knowing, like a gate the project has turned off. */
  readonly notes: readonly string[];
}

export async function validateProject(root: IssuesRoot): Promise<Validation> {
  const problems: string[] = [];
  const notes: string[] = [];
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

  const hasChecks = await access(checksPath(root)).then(
    () => true,
    () => false,
  );
  if (!hasChecks) {
    notes.push(`no ${CHECKS}: finished tickets become pull requests without running any checks (mdticket init writes a starter)`);
  }
  return { problems, notes };
}
