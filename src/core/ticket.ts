import { randomUUID } from "node:crypto";
import { access, link, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import YAML, { isScalar, type Document } from "yaml";
import { isPhaseName, loadConfig } from "./config.ts";
import { replaceSections } from "./sections.ts";
import { MdtError, fields, isErrnoCode, isFiniteNumber, isNonEmptyString, isRecord, isNonEmptyStringArray, isTimestamp, oneOf } from "./parse.ts";
import type { Config, IssuesRoot, MetaPatch, Ticket, TicketFile, TicketId, TicketKind, TicketMeta, TicketMode } from "./types.ts";

export const TICKET_KINDS = ["task", "bug", "spike", "sprint"] as const satisfies readonly TicketKind[];
const TICKET_MODES = ["agent", "manual"] as const satisfies readonly TicketMode[];
const TICKET_ID = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;
const YAML_FORMAT = { lineWidth: 0, nullStr: "", flowCollectionPadding: false } as const;

export const isTicketKind = oneOf(TICKET_KINDS);
const isTicketMode = oneOf(TICKET_MODES);

export function isTicketId(value: unknown): value is TicketId {
  return typeof value === "string" && TICKET_ID.test(value);
}

function isTicketIdList(value: unknown): value is TicketId[] {
  return Array.isArray(value) && value.every(isTicketId);
}

export function parseTicketId(value: string): TicketId {
  if (!isTicketId(value)) throw new MdtError("invalid_argument", `"${value}" is not a ticket id like MDT-1`);
  return value;
}

type FieldPatch = { readonly [K in keyof TicketMeta]?: TicketMeta[K] | null };
export type NewTicket = Omit<MetaPatch, "phase"> & { readonly title: string };

function parseMeta(input: unknown, where: string): TicketMeta {
  if (!isRecord(input)) throw new MdtError("invalid_ticket", `${where}: frontmatter must be a YAML mapping`);
  const problems: string[] = [];
  const f = fields(input, problems);
  const id = f.required("id", isTicketId, "a ticket id like MDT-1");
  const title = f.required("title", isNonEmptyString, "a non-empty string");
  const kind = f.optional("kind", isTicketKind, TICKET_KINDS.join(" | ")) ?? "task";
  const phase = f.required("phase", isPhaseName, "a column name");
  const mode = f.optional("mode", isTicketMode, TICKET_MODES.join(" | ")) ?? "agent";
  const priority = f.optional("priority", isNonEmptyString, "a string");
  const assignee = f.optional("assignee", isNonEmptyString, "a string");
  const reporter = f.optional("reporter", isNonEmptyString, "a string");
  const labels = f.optional("labels", isNonEmptyStringArray, "a list of strings") ?? [];
  const parent = f.optional("parent", isTicketId, "a ticket id");
  const depends_on = f.optional("depends_on", isTicketIdList, "a list of ticket ids") ?? [];
  const rank = f.optional("rank", isFiniteNumber, "a number");
  const created = f.required("created", isTimestamp, "an ISO timestamp");
  const updated = f.required("updated", isTimestamp, "an ISO timestamp");
  const closed = f.optional("closed", isTimestamp, "an ISO timestamp");
  if (
    problems.length > 0 ||
    id === undefined ||
    title === undefined ||
    phase === undefined ||
    created === undefined ||
    updated === undefined
  ) {
    throw new MdtError("invalid_ticket", `${where}: ${problems.join("; ")}`);
  }
  return {
    id,
    title,
    kind,
    phase,
    mode,
    labels,
    depends_on,
    created,
    updated,
    ...(priority === undefined ? {} : { priority }),
    ...(assignee === undefined ? {} : { assignee }),
    ...(reporter === undefined ? {} : { reporter }),
    ...(parent === undefined ? {} : { parent }),
    ...(rank === undefined ? {} : { rank }),
    ...(closed === undefined ? {} : { closed }),
  };
}

function split(text: string, where: string): { doc: Document; body: string } {
  const match = FRONTMATTER.exec(text);
  if (match === null || match.index !== 0) {
    throw new MdtError("invalid_ticket", `${where}: must start with a --- frontmatter block ---`);
  }
  const doc = YAML.parseDocument(match[1] ?? "");
  const [error] = doc.errors;
  if (error !== undefined) throw new MdtError("invalid_ticket", `${where}: ${error.message.split("\n")[0]}`);
  return { doc, body: text.slice(match[0].length) };
}

export function parseTicket(text: string, where = "ticket"): Ticket {
  const { doc, body } = split(text, where);
  return { meta: parseMeta(doc.toJS(), where), body };
}

function rewrite(text: string, patch: FieldPatch, where: string, newBody?: string): { text: string; ticket: Ticket } {
  const { doc, body: oldBody } = split(text, where);
  const body = newBody ?? oldBody;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const node = doc.get(key, true);
    if (isScalar(node) && !Array.isArray(value)) node.value = value;
    else if (value !== null || doc.has(key)) doc.set(key, doc.createNode(value, { flow: true }));
  }
  const meta = parseMeta(doc.toJS(), where);
  return { ticket: { meta, body }, text: `---\n${doc.toString(YAML_FORMAT)}---\n${body}` };
}

export function ticketPath(root: IssuesRoot, id: TicketId): string {
  return join(root, "tickets", `${id}.md`);
}

function tempPath(path: string): string {
  return join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const temp = tempPath(path);
  await writeFile(temp, text);
  try {
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

async function writeExclusive(path: string, text: string): Promise<boolean> {
  const temp = tempPath(path);
  await writeFile(temp, text);
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    if (isErrnoCode(error, "EEXIST")) return false;
    throw error;
  } finally {
    await unlink(temp);
  }
}

function notFound(error: unknown, id: TicketId): unknown {
  return isErrnoCode(error, "ENOENT") ? new MdtError("ticket_not_found", `ticket ${id} does not exist`) : error;
}

export async function requireTicket(root: IssuesRoot, id: TicketId): Promise<void> {
  await access(ticketPath(root, id)).catch((error: unknown) => {
    throw notFound(error, id);
  });
}

async function readWithMtime(path: string, id: TicketId): Promise<{ text: string; mtimeMs: number }> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    throw notFound(error, id);
  }
  try {
    const { mtimeMs } = await handle.stat();
    return { text: await handle.readFile("utf8"), mtimeMs };
  } finally {
    await handle.close();
  }
}

export async function listTicketIds(root: IssuesRoot): Promise<TicketId[]> {
  let names: string[];
  try {
    names = await readdir(join(root, "tickets"));
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -".md".length))
    .filter(isTicketId)
    .sort(compareTicketIds);
}

function compareTicketIds(a: TicketId, b: TicketId): number {
  const [, prefixA = "", numberA = "0"] = TICKET_ID.exec(a) ?? [];
  const [, prefixB = "", numberB = "0"] = TICKET_ID.exec(b) ?? [];
  return prefixA.localeCompare(prefixB) || Number(numberA) - Number(numberB);
}

export async function readTicket(root: IssuesRoot, id: TicketId): Promise<TicketFile> {
  const path = ticketPath(root, id);
  const { text, mtimeMs } = await readWithMtime(path, id);
  const ticket = parseTicket(text, path);
  if (ticket.meta.id !== id) {
    throw new MdtError("invalid_ticket", `${path}: id ${ticket.meta.id} does not match the file name`);
  }
  return { ...ticket, path, mtimeMs };
}

function makeId(prefix: string, n: number): TicketId {
  const id = `${prefix}-${n}`;
  if (!isTicketId(id)) throw new MdtError("invalid_config", `prefix "${prefix}" cannot form a ticket id`);
  return id;
}

async function nextNumber(root: IssuesRoot, prefix: string): Promise<number> {
  const numbers = (await listTicketIds(root)).flatMap((id) => {
    const [, idPrefix, n] = TICKET_ID.exec(id) ?? [];
    return idPrefix === prefix ? [Number(n)] : [];
  });
  return Math.max(0, ...numbers) + 1;
}

export async function nextId(root: IssuesRoot): Promise<TicketId> {
  const { prefix } = await loadConfig(root);
  return makeId(prefix, await nextNumber(root, prefix));
}

interface Template {
  readonly path: string;
  readonly text: string;
  readonly body: string;
}

async function readTemplate(root: IssuesRoot): Promise<Template> {
  const path = join(root, "TEMPLATE.md");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      throw new MdtError("template_missing", `${path} is missing; run mdticket init to restore it`);
    }
    throw error;
  }
  return { path, text, body: split(text, path).body };
}

function newTicketFields(config: Config, n: number, input: NewTicket, created: string): FieldPatch {
  return { ...input, id: makeId(config.prefix, n), phase: config.columns[0].name, created, updated: created };
}

export async function checkTemplate(root: IssuesRoot, config: Config): Promise<void> {
  const { text, path, body } = await readTemplate(root);
  rewrite(text, newTicketFields(config, 1, { title: "Template check" }, new Date().toISOString()), path, body);
}

export async function createTicket(
  root: IssuesRoot,
  input: NewTicket,
  sections: Readonly<Record<string, string>> = {},
): Promise<TicketFile> {
  const config = await loadConfig(root);
  const template = await readTemplate(root);
  const body = replaceSections(template.body, sections);
  await mkdir(join(root, "tickets"), { recursive: true });
  const created = new Date().toISOString();
  for (let n = await nextNumber(root, config.prefix); ; n += 1) {
    const { text, ticket } = rewrite(template.text, newTicketFields(config, n, input, created), template.path, body);
    const path = ticketPath(root, ticket.meta.id);
    if (await writeExclusive(path, text)) return { ...ticket, path, mtimeMs: (await stat(path)).mtimeMs };
  }
}

export interface TicketUpdate {
  readonly meta?: MetaPatch;
  readonly body?: string;
}

export async function updateTicket(
  root: IssuesRoot,
  id: TicketId,
  update: TicketUpdate,
  options: { readonly expectedMtimeMs?: number } = {},
): Promise<TicketFile> {
  const path = ticketPath(root, id);
  const current = await readWithMtime(path, id);
  if (options.expectedMtimeMs !== undefined && options.expectedMtimeMs !== current.mtimeMs) {
    throw new MdtError("stale_write", `${id} changed on disk since it was loaded; reload it and retry`);
  }
  const patch = { ...update.meta, updated: new Date().toISOString() };
  const { text, ticket } = rewrite(current.text, patch, path, update.body);
  if (ticket.meta.id !== id) {
    throw new MdtError("invalid_ticket", `${path}: id ${ticket.meta.id} does not match the file name`);
  }
  await writeAtomic(path, text);
  return { ...ticket, path, mtimeMs: (await stat(path)).mtimeMs };
}

const SECTION_WRITE_ATTEMPTS = 3;

export async function updateSections(
  root: IssuesRoot,
  id: TicketId,
  texts: Readonly<Record<string, string>>,
): Promise<TicketFile> {
  for (let attempt = 1; ; attempt += 1) {
    const ticket = await readTicket(root, id);
    const body = replaceSections(ticket.body, texts);
    try {
      return await updateTicket(root, id, { body }, { expectedMtimeMs: ticket.mtimeMs });
    } catch (error) {
      if (!(error instanceof MdtError && error.code === "stale_write") || attempt === SECTION_WRITE_ATTEMPTS) throw error;
    }
  }
}
